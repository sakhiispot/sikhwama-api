'use strict';

/**
 * Sikhwama backend API - the business logic.
 *
 * Every money action goes through here. Firestore security rules block the
 * app from writing money data directly, so these checks cannot be bypassed.
 *
 *   createGroup          create a stokvel (caller becomes chairperson)
 *   joinGroup            join with a 6-character invite code
 *   setRole              chairperson assigns treasurer / secretary / member / hands over chair
 *   recordContribution   member records a payment (status: pending), optional proof photo
 *   confirmContribution  treasurer/chair confirms or rejects (updates balance + ledger)
 *   createRequest        committee proposes a payout / loan / withdrawal
 *   approveRequest       other committee members approve; money moves only when enough approve
 *   computeShareOut      preview of each member's year-end share
 *
 * Dependencies (database, messaging) are passed in, so the same code runs on
 * Vercel and in the automated tests.
 */

const L = require('./ledger');

const KIND_LABEL = { contribution: 'contribution', loan_repayment: 'loan repayment' };
const MAX_PROOF_BASE64 = 900000; // about 650 KB image
const PROOF_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const STATUS = {
  'invalid-argument': 400,
  'failed-precondition': 400,
  unauthenticated: 401,
  'permission-denied': 403,
  'not-found': 404,
  'resource-exhausted': 429,
  internal: 500,
};

/** An error with a code the app understands, e.g. 'permission-denied'. */
class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = STATUS[code] || 500;
  }
}

function createHandlers({ db, FieldValue, messaging, logger = console }) {
  const groupsCol = () => db.collection('groups');
  const now = () => FieldValue.serverTimestamp();

  // ------------------------------------------------------------ helpers

  function roleIn(group, uid) {
    const role = group.roles && group.roles[uid];
    if (!role) throw new ApiError('permission-denied', 'You are not a member of this group.');
    return role;
  }

  async function readGroup(ref, tx) {
    const snap = tx ? await tx.get(ref) : await ref.get();
    if (!snap.exists) throw new ApiError('not-found', 'Group not found.');
    return snap.data();
  }

  async function displayName(user) {
    const snap = await db.doc(`users/${user.uid}`).get();
    return (snap.exists && snap.get('name')) || user.name || user.email || 'Member';
  }

  const nameOf = (group, uid) => (group.memberNames && group.memberNames[uid]) || 'Member';

  async function uniqueInviteCode() {
    for (let i = 0; i < 10; i++) {
      const code = L.generateInviteCode();
      const clash = await groupsCol().where('inviteCode', '==', code).limit(1).get();
      if (clash.empty) return code;
    }
    throw new ApiError('resource-exhausted', 'Could not create an invite code. Please try again.');
  }

  function ledgerEntry({ type, amountCents, balanceAfterCents, memberId, refId, actorId, description }) {
    return {
      type,
      direction: L.direction(type),
      amountCents,
      balanceAfterCents,
      memberId,
      refId,
      actorId,
      description,
      createdAt: now(),
    };
  }

  /** Push notification to users. Never makes the main action fail. */
  async function notify(uids, title, body, data = {}) {
    const unique = [...new Set(uids)].filter(Boolean);
    if (unique.length === 0 || !messaging) return;
    try {
      const snaps = await db.getAll(...unique.map((uid) => db.doc(`users/${uid}`)));
      const tokens = [];
      const owners = [];
      snaps.forEach((snap) => {
        (snap.get('fcmTokens') || []).forEach((t) => {
          tokens.push(t);
          owners.push(snap.id);
        });
      });
      if (tokens.length === 0) return;
      const stringData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]));
      const res = await messaging.sendEachForMulticast({
        tokens: tokens.slice(0, 500),
        notification: { title, body },
        data: stringData,
      });
      const cleanups = [];
      res.responses.forEach((r, i) => {
        const code = r.error && r.error.code;
        if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
          cleanups.push(db.doc(`users/${owners[i]}`).update({ fcmTokens: FieldValue.arrayRemove(tokens[i]) }));
        }
      });
      await Promise.all(cleanups);
    } catch (err) {
      logger.warn('Notification failed:', err.message || err);
    }
  }

  // ------------------------------------------------------------ groups

  async function createGroup(user, data) {
    const name = L.cleanText(data.name, 3, 60, 'Group name');
    const contributionCents = L.toCents(data.contributionAmount);
    const approvalsRequired = L.validateApprovalsRequired(data.approvalsRequired ?? 2);
    const inviteCode = await uniqueInviteCode();
    const myName = await displayName(user);

    const ref = groupsCol().doc();
    await ref.set({
      name,
      contributionCents,
      approvalsRequired,
      inviteCode,
      createdBy: user.uid,
      memberIds: [user.uid],
      roles: { [user.uid]: 'chair' },
      memberNames: { [user.uid]: myName },
      contributedCents: {},
      balanceCents: 0,
      createdAt: now(),
    });
    return { groupId: ref.id, inviteCode };
  }

  async function joinGroup(user, data) {
    const uid = user.uid;
    const code = String(data.inviteCode || '').trim().toUpperCase();
    if (!/^[A-Z2-9]{6}$/.test(code)) throw new ApiError('invalid-argument', 'Enter the 6-character invite code.');

    const found = await groupsCol().where('inviteCode', '==', code).limit(1).get();
    if (found.empty) throw new ApiError('not-found', 'No group found with that invite code.');
    const doc = found.docs[0];
    const group = doc.data();

    if (group.roles && group.roles[uid]) return { groupId: doc.id, alreadyMember: true };
    if ((group.memberIds || []).length >= L.MAX_MEMBERS) {
      throw new ApiError('failed-precondition', 'This group is full.');
    }

    const myName = await displayName(user);
    await doc.ref.update({
      memberIds: FieldValue.arrayUnion(uid),
      [`roles.${uid}`]: 'member',
      [`memberNames.${uid}`]: myName,
    });
    await notify(L.committeeIds(group.roles), group.name, `${myName} joined the group.`, { groupId: doc.id });
    return { groupId: doc.id, alreadyMember: false };
  }

  async function setRole(user, data) {
    const uid = user.uid;
    const groupId = L.cleanId(data.groupId, 'group');
    const memberId = L.cleanId(data.memberId, 'member');
    const role = L.assertRole(data.role);
    const ref = groupsCol().doc(groupId);

    const group = await db.runTransaction(async (tx) => {
      const g = await readGroup(ref, tx);
      if (roleIn(g, uid) !== 'chair') {
        throw new ApiError('permission-denied', 'Only the chairperson can change roles.');
      }
      if (memberId === uid) throw new L.RuleError('You cannot change your own role.');
      if (!g.roles[memberId]) throw new ApiError('not-found', 'That person is not a member of this group.');

      const update = { [`roles.${memberId}`]: role };
      if (role === 'chair') update[`roles.${uid}`] = 'member'; // hand over the chair
      tx.update(ref, update);
      return g;
    });

    await notify([memberId], group.name, `You are now the ${role} of ${group.name}.`, { groupId });
    return { ok: true };
  }

  // ------------------------------------------------------------ contributions

  async function recordContribution(user, data) {
    const uid = user.uid;
    const groupId = L.cleanId(data.groupId, 'group');
    const ref = groupsCol().doc(groupId);
    const group = await readGroup(ref);
    roleIn(group, uid);

    const amountCents = L.toCents(data.amount);
    const period = L.assertPeriod(data.period);
    const kind = L.assertKind(data.kind || 'contribution');

    let loanId = null;
    if (kind === 'loan_repayment') {
      loanId = L.cleanId(data.loanId, 'loan');
      const loan = await ref.collection('requests').doc(loanId).get();
      if (!loan.exists || loan.get('type') !== 'loan' || loan.get('status') !== 'approved') {
        throw new L.RuleError('Choose an active loan to repay.');
      }
      if (loan.get('beneficiaryId') !== uid) throw new L.RuleError('You can only repay your own loan.');
      if (loan.get('loanStatus') === 'repaid') throw new L.RuleError('This loan is already fully repaid.');
    }

    let proof = null;
    if (data.proofBase64) {
      const b64 = data.proofBase64;
      const type = data.proofType || 'image/jpeg';
      if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(b64) || !PROOF_TYPES.includes(type)) {
        throw new ApiError('invalid-argument', 'The proof of payment must be a photo.');
      }
      if (b64.length > MAX_PROOF_BASE64) {
        throw new ApiError('invalid-argument', 'The photo is too large. Please choose a smaller one.');
      }
      proof = { data: b64, contentType: type };
    }

    const myName = nameOf(group, uid);
    const cRef = ref.collection('contributions').doc();
    if (proof) {
      await ref.collection('proofs').doc(cRef.id).set({ memberId: uid, ...proof, createdAt: now() });
    }
    await cRef.set({
      memberId: uid,
      memberName: myName,
      amountCents,
      period,
      kind,
      loanId,
      hasProof: !!proof,
      status: 'pending',
      createdAt: now(),
    });

    await notify(
      L.confirmerIds(group.roles).filter((id) => id !== uid),
      group.name,
      `${myName} recorded a ${KIND_LABEL[kind]} of ${L.formatCents(amountCents)} for ${period}. Please confirm.`,
      { groupId, contributionId: cRef.id },
    );
    return { contributionId: cRef.id };
  }

  async function confirmContribution(user, data) {
    const uid = user.uid;
    const groupId = L.cleanId(data.groupId, 'group');
    const contributionId = L.cleanId(data.contributionId, 'contribution');
    const accept = data.accept === true;
    const ref = groupsCol().doc(groupId);
    const cRef = ref.collection('contributions').doc(contributionId);

    const { group, c } = await db.runTransaction(async (tx) => {
      // reads first (Firestore rule for transactions)
      const g = await readGroup(ref, tx);
      const role = roleIn(g, uid);
      const cSnap = await tx.get(cRef);
      if (!cSnap.exists) throw new ApiError('not-found', 'Contribution not found.');
      const contribution = cSnap.data();
      L.assertCanConfirm({ actorId: uid, actorRole: role, contribution });

      let loanSnap = null;
      if (accept && contribution.kind === 'loan_repayment' && contribution.loanId) {
        loanSnap = await tx.get(ref.collection('requests').doc(contribution.loanId));
      }

      // then writes
      if (!accept) {
        tx.update(cRef, { status: 'rejected', reviewedBy: uid, reviewedAt: now() });
        return { group: g, c: contribution };
      }

      const balanceAfterCents = (g.balanceCents || 0) + contribution.amountCents;
      const groupUpdate = { balanceCents: balanceAfterCents };
      if (contribution.kind === 'contribution') {
        groupUpdate[`contributedCents.${contribution.memberId}`] = FieldValue.increment(contribution.amountCents);
      }
      tx.update(ref, groupUpdate);
      tx.update(cRef, { status: 'confirmed', reviewedBy: uid, reviewedAt: now() });

      if (loanSnap && loanSnap.exists) {
        const repaidCents = (loanSnap.get('repaidCents') || 0) + contribution.amountCents;
        const due = loanSnap.get('totalDueCents') || 0;
        tx.update(loanSnap.ref, { repaidCents, loanStatus: repaidCents >= due ? 'repaid' : 'active' });
      }

      tx.set(
        ref.collection('ledger').doc(),
        ledgerEntry({
          type: contribution.kind,
          amountCents: contribution.amountCents,
          balanceAfterCents,
          memberId: contribution.memberId,
          refId: contributionId,
          actorId: uid,
          description: `${KIND_LABEL[contribution.kind]} from ${contribution.memberName} (${contribution.period})`,
        }),
      );
      return { group: g, c: contribution };
    });

    const what = `${KIND_LABEL[c.kind]} of ${L.formatCents(c.amountCents)} for ${c.period}`;
    await notify(
      [c.memberId],
      group.name,
      accept ? `Your ${what} was confirmed.` : `Your ${what} was rejected. Please speak to the treasurer.`,
      { groupId, contributionId },
    );
    return { status: accept ? 'confirmed' : 'rejected' };
  }

  // ------------------------------------------------------------ payouts, loans, withdrawals

  async function createRequest(user, data) {
    const uid = user.uid;
    const groupId = L.cleanId(data.groupId, 'group');
    const ref = groupsCol().doc(groupId);
    const group = await readGroup(ref);
    const role = roleIn(group, uid);
    if (!L.COMMITTEE.includes(role)) {
      throw new ApiError('permission-denied', 'Only the chairperson, treasurer or secretary can create requests.');
    }

    const type = L.assertRequestType(data.type);
    const amountCents = L.toCents(data.amount);
    const beneficiaryId = L.cleanId(data.beneficiaryId, 'member');
    if (!group.roles[beneficiaryId]) throw new L.RuleError('The person being paid must be a group member.');
    const reason = L.cleanText(data.reason, 3, 200, 'Reason');

    const balance = group.balanceCents || 0;
    if (amountCents > balance) {
      throw new L.RuleError(`The group only has ${L.formatCents(balance)} available.`);
    }
    const approvalsRequired = group.approvalsRequired || 2;
    if (L.eligibleApprovers(group.roles, uid, beneficiaryId).length < approvalsRequired) {
      throw new L.RuleError(
        `This needs ${approvalsRequired} approval(s) from committee members other than you and the person being paid. Assign more committee roles first.`,
      );
    }

    let interestRate = null;
    let totalDueCents = null;
    if (type === 'loan') {
      interestRate = L.validateInterestRate(data.interestRate);
      totalDueCents = L.loanTotalDue(amountCents, interestRate);
    }

    const creatorName = nameOf(group, uid);
    const beneficiaryName = nameOf(group, beneficiaryId);
    const docRef = await ref.collection('requests').add({
      type,
      amountCents,
      beneficiaryId,
      beneficiaryName,
      reason,
      interestRate,
      totalDueCents,
      status: 'pending',
      approvals: [],
      approvalsRequired,
      createdBy: uid,
      createdByName: creatorName,
      createdAt: now(),
    });

    await notify(
      (group.memberIds || []).filter((id) => id !== uid),
      group.name,
      `${creatorName} requested a ${type} of ${L.formatCents(amountCents)} to ${beneficiaryName}. Committee approval needed.`,
      { groupId, requestId: docRef.id },
    );
    return { requestId: docRef.id };
  }

  async function approveRequest(user, data) {
    const uid = user.uid;
    const groupId = L.cleanId(data.groupId, 'group');
    const requestId = L.cleanId(data.requestId, 'request');
    const approve = data.approve === true;
    const ref = groupsCol().doc(groupId);
    const rRef = ref.collection('requests').doc(requestId);

    const { group, r, outcome } = await db.runTransaction(async (tx) => {
      const g = await readGroup(ref, tx);
      const role = roleIn(g, uid);
      const rSnap = await tx.get(rRef);
      if (!rSnap.exists) throw new ApiError('not-found', 'Request not found.');
      const request = rSnap.data();

      const result = L.applyApproval({
        request,
        actorId: uid,
        actorRole: role,
        approve,
        approvalsRequired: request.approvalsRequired || g.approvalsRequired || 2,
      });

      const update = { approvals: result.approvals, status: result.status };
      if (result.status === 'rejected') {
        update.rejectedBy = uid;
        update.decidedAt = now();
      }
      if (result.status === 'approved') {
        const balance = g.balanceCents || 0;
        if (request.amountCents > balance) {
          throw new L.RuleError(`Not enough money: the group has ${L.formatCents(balance)}.`);
        }
        const balanceAfterCents = balance - request.amountCents;
        tx.update(ref, { balanceCents: balanceAfterCents });
        update.decidedAt = now();
        if (request.type === 'loan') {
          update.repaidCents = 0;
          update.loanStatus = 'active';
        }
        tx.set(
          ref.collection('ledger').doc(),
          ledgerEntry({
            type: request.type,
            amountCents: request.amountCents,
            balanceAfterCents,
            memberId: request.beneficiaryId,
            refId: requestId,
            actorId: uid,
            description: `${request.type} to ${request.beneficiaryName}: ${request.reason}`,
          }),
        );
      }
      tx.update(rRef, update);
      return { group: g, r: request, outcome: result };
    });

    const what = `${r.type} of ${L.formatCents(r.amountCents)} to ${r.beneficiaryName}`;
    if (outcome.status === 'approved') {
      await notify(group.memberIds || [], group.name, `The ${what} was approved and paid out.`, { groupId, requestId });
    } else if (outcome.status === 'rejected') {
      await notify([r.createdBy, r.beneficiaryId], group.name, `The ${what} was rejected.`, { groupId, requestId });
    } else {
      await notify(
        [r.createdBy],
        group.name,
        `The ${what} has ${outcome.approvals.length} of ${r.approvalsRequired} approvals.`,
        { groupId, requestId },
      );
    }
    return { status: outcome.status, approvals: outcome.approvals.length };
  }

  // ------------------------------------------------------------ share-out

  async function computeShareOut(user, data) {
    const groupId = L.cleanId(data.groupId, 'group');
    const group = await readGroup(groupsCol().doc(groupId));
    roleIn(group, user.uid);

    const shares = L.computeShareOut(group.contributedCents || {}, group.balanceCents || 0);
    const totalContributedCents = shares.reduce((s, r) => s + r.contributedCents, 0);
    return {
      balanceCents: group.balanceCents || 0,
      totalContributedCents,
      shares: shares.map((s) => ({ ...s, name: nameOf(group, s.memberId) })),
    };
  }

  return {
    createGroup,
    joinGroup,
    setRole,
    recordContribution,
    confirmContribution,
    createRequest,
    approveRequest,
    computeShareOut,
  };
}

module.exports = { createHandlers, ApiError };
