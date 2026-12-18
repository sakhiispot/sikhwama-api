'use strict';

/**
 * End-to-end test of a full stokvel year, run against an in-memory database:
 * create -> join -> roles -> contributions -> loan -> repayment -> share-out,
 * plus the anti-fraud rules and the HTTP layer.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeDb, FieldValue, fakeMessaging } = require('./fake-firestore');
const { createHandlers } = require('../lib/handlers');
const { createRouter } = require('../lib/router');

const thandi = { uid: 'thandi', email: 'thandi@demo.app' };
const sipho = { uid: 'sipho', email: 'sipho@demo.app' };
const lindiwe = { uid: 'lindiwe', email: 'lindiwe@demo.app' };
const outsider = { uid: 'outsider', email: 'x@demo.app' };

async function setup() {
  const db = new FakeDb();
  const messaging = fakeMessaging();
  const logger = { warn() {}, error() {} };
  const api = createHandlers({ db, FieldValue, messaging, logger });
  for (const [u, name] of [[thandi, 'Thandi'], [sipho, 'Sipho'], [lindiwe, 'Lindiwe']]) {
    await db.doc(`users/${u.uid}`).set({ name, fcmTokens: [`token-${u.uid}`] });
  }
  return { db, api, messaging };
}

async function group(db, id) {
  return (await db.doc(`groups/${id}`).get()).data();
}

test('a full stokvel cycle with the anti-fraud rules', async () => {
  const { db, api, messaging } = await setup();

  // create and join
  const { groupId, inviteCode } = await api.createGroup(thandi, {
    name: 'Bomake Stokvel',
    contributionAmount: 500,
    approvalsRequired: 1,
  });
  assert.match(inviteCode, /^[A-Z2-9]{6}$/);
  await api.joinGroup(sipho, { inviteCode: inviteCode.toLowerCase() });
  await api.joinGroup(lindiwe, { inviteCode });
  assert.deepEqual((await api.joinGroup(lindiwe, { inviteCode })).alreadyMember, true);
  await assert.rejects(api.joinGroup(outsider, { inviteCode: 'ZZZZZZ' }), /No group found/);

  // roles
  await assert.rejects(api.setRole(sipho, { groupId, memberId: lindiwe.uid, role: 'treasurer' }), /Only the chairperson/);
  await api.setRole(thandi, { groupId, memberId: sipho.uid, role: 'treasurer' });
  await api.setRole(thandi, { groupId, memberId: lindiwe.uid, role: 'secretary' });
  let g = await group(db, groupId);
  assert.deepEqual(g.roles, { thandi: 'chair', sipho: 'treasurer', lindiwe: 'secretary' });
  assert.equal(g.memberNames.sipho, 'Sipho');

  // outsiders see nothing
  await assert.rejects(api.computeShareOut(outsider, { groupId }), /not a member/);

  // Lindiwe pays with proof, Sipho confirms
  const { contributionId: c1 } = await api.recordContribution(lindiwe, {
    groupId,
    amount: 500,
    period: '2026-12',
    proofBase64: Buffer.from('fake-jpeg').toString('base64'),
    proofType: 'image/jpeg',
  });
  const proof = (await db.doc(`groups/${groupId}/proofs/${c1}`).get()).data();
  assert.equal(proof.memberId, 'lindiwe');
  assert.equal((await db.doc(`groups/${groupId}/contributions/${c1}`).get()).get('hasProof'), true);

  await assert.rejects(api.confirmContribution(lindiwe, { groupId, contributionId: c1, accept: true }), /Only the treasurer/);
  await api.confirmContribution(sipho, { groupId, contributionId: c1, accept: true });
  await assert.rejects(api.confirmContribution(sipho, { groupId, contributionId: c1, accept: true }), /already been reviewed/);
  g = await group(db, groupId);
  assert.equal(g.balanceCents, 50000);
  assert.equal(g.contributedCents.lindiwe, 50000);

  // Sipho cannot confirm his own payment; Thandi does
  const { contributionId: c2 } = await api.recordContribution(sipho, { groupId, amount: '500', period: '2026-12' });
  await assert.rejects(api.confirmContribution(sipho, { groupId, contributionId: c2, accept: true }), /your own contribution/);
  await api.confirmContribution(thandi, { groupId, contributionId: c2, accept: true });

  // A rejected payment changes nothing
  const { contributionId: c3 } = await api.recordContribution(lindiwe, { groupId, amount: 9999, period: '2026-11' });
  await api.confirmContribution(sipho, { groupId, contributionId: c3, accept: false });
  g = await group(db, groupId);
  assert.equal(g.balanceCents, 100000);

  // Loan: Sipho requests E300 to Thandi at 10%
  await assert.rejects(
    api.createRequest(sipho, { groupId, type: 'loan', amount: 5000, beneficiaryId: 'thandi', reason: 'Too much', interestRate: 10 }),
    /only has E1,000.00/,
  );
  const { requestId } = await api.createRequest(sipho, {
    groupId,
    type: 'loan',
    amount: 300,
    beneficiaryId: 'thandi',
    reason: 'School fees',
    interestRate: 10,
  });
  await assert.rejects(api.approveRequest(thandi, { groupId, requestId, approve: true }), /paid to yourself/);
  await assert.rejects(api.approveRequest(sipho, { groupId, requestId, approve: true }), /created this request/);
  const out = await api.approveRequest(lindiwe, { groupId, requestId, approve: true });
  assert.equal(out.status, 'approved');
  g = await group(db, groupId);
  assert.equal(g.balanceCents, 70000);

  const loan = (await db.doc(`groups/${groupId}/requests/${requestId}`).get()).data();
  assert.equal(loan.totalDueCents, 33000);
  assert.equal(loan.loanStatus, 'active');

  // Only the borrower can repay
  await assert.rejects(
    api.recordContribution(lindiwe, { groupId, amount: 330, period: '2026-12', kind: 'loan_repayment', loanId: requestId }),
    /your own loan/,
  );
  const { contributionId: c4 } = await api.recordContribution(thandi, {
    groupId,
    amount: 330,
    period: '2026-12',
    kind: 'loan_repayment',
    loanId: requestId,
  });
  await api.confirmContribution(sipho, { groupId, contributionId: c4, accept: true });
  assert.equal((await db.doc(`groups/${groupId}/requests/${requestId}`).get()).get('loanStatus'), 'repaid');
  g = await group(db, groupId);
  assert.equal(g.balanceCents, 103000);
  assert.equal(g.contributedCents.thandi, undefined, 'repayments are not counted as contributions');

  // Share-out: interest is shared by contributors
  const share = await api.computeShareOut(thandi, { groupId });
  assert.equal(share.balanceCents, 103000);
  const byName = Object.fromEntries(share.shares.map((s) => [s.name, s.shareCents]));
  assert.deepEqual(byName, { Lindiwe: 51500, Sipho: 51500 });

  // Ledger: 2 contributions in, loan out, repayment in
  const ledger = await db.collection(`groups/${groupId}/ledger`).get();
  assert.equal(ledger.size, 4);
  const last = ledger.docs.map((d) => d.data()).find((e) => e.type === 'loan_repayment');
  assert.equal(last.balanceAfterCents, 103000);
  assert.equal(last.direction, 'in');

  // Notifications were sent along the way
  assert.ok(messaging.sent.length >= 8);
});

test('one rejection cancels a payout and no money moves', async () => {
  const { db, api } = await setup();
  const { groupId, inviteCode } = await api.createGroup(thandi, { name: 'Test Group', contributionAmount: 100, approvalsRequired: 2 });
  await api.joinGroup(sipho, { inviteCode });
  await api.joinGroup(lindiwe, { inviteCode });

  // with only a chair, nobody else can approve
  const { contributionId } = await api.recordContribution(sipho, { groupId, amount: 100, period: '2026-12' });
  await api.confirmContribution(thandi, { groupId, contributionId, accept: true });
  await assert.rejects(
    api.createRequest(thandi, { groupId, type: 'payout', amount: 50, beneficiaryId: 'sipho', reason: 'Payout' }),
    /Assign more committee roles/,
  );

  await api.setRole(thandi, { groupId, memberId: 'sipho', role: 'treasurer' });
  await api.setRole(thandi, { groupId, memberId: 'lindiwe', role: 'secretary' });
  // creator Thandi, beneficiary Thandi -> only 2 approvers left (Sipho, Lindiwe) = enough for 2
  const { requestId } = await api.createRequest(thandi, { groupId, type: 'payout', amount: 50, beneficiaryId: 'thandi', reason: 'Payout' });
  const first = await api.approveRequest(sipho, { groupId, requestId, approve: true });
  assert.equal(first.status, 'pending');
  const second = await api.approveRequest(lindiwe, { groupId, requestId, approve: false });
  assert.equal(second.status, 'rejected');
  assert.equal((await group(db, groupId)).balanceCents, 10000);
});

test('the chair can hand over the chair', async () => {
  const { db, api } = await setup();
  const { groupId, inviteCode } = await api.createGroup(thandi, { name: 'Handover', contributionAmount: 100 });
  await api.joinGroup(sipho, { inviteCode });
  await api.setRole(thandi, { groupId, memberId: 'sipho', role: 'chair' });
  const g = await group(db, groupId);
  assert.deepEqual(g.roles, { thandi: 'member', sipho: 'chair' });
  await assert.rejects(api.setRole(thandi, { groupId, memberId: 'sipho', role: 'member' }), /Only the chairperson/);
});

test('bad input is refused', async () => {
  const { api } = await setup();
  await assert.rejects(api.createGroup(thandi, { name: 'ab', contributionAmount: 100 }), /at least 3/);
  await assert.rejects(api.createGroup(thandi, { name: 'Good name', contributionAmount: -1 }), /more than zero/);
  const { groupId } = await api.createGroup(thandi, { name: 'Valid', contributionAmount: 100 });
  await assert.rejects(api.recordContribution(thandi, { groupId, amount: 100, period: '12/2026' }), /2026-12/);
  await assert.rejects(
    api.recordContribution(thandi, { groupId, amount: 100, period: '2026-12', proofBase64: 'not base64!!', proofType: 'image/jpeg' }),
    /must be a photo/,
  );
  await assert.rejects(
    api.recordContribution(thandi, { groupId, amount: 100, period: '2026-12', proofBase64: 'A'.repeat(900004), proofType: 'image/jpeg' }),
    /too large/,
  );
  await assert.rejects(api.computeShareOut(thandi, { groupId: '../../etc' }), /Invalid group/);
});

// ------------------------------------------------------------ HTTP layer

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(b) {
      this.body = b ? JSON.parse(b) : null;
    },
  };
}

test('HTTP layer: CORS, sign-in and errors', async () => {
  const { api } = await setup();
  const handle = createRouter({
    handlers: api,
    verifyToken: async (t) => {
      if (t === 'good-token') return thandi;
      throw new Error('bad');
    },
    logger: { error() {} },
  });

  let res = fakeRes();
  await handle({ method: 'OPTIONS', headers: {} }, res, 'createGroup');
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], '*');

  res = fakeRes();
  await handle({ method: 'GET', headers: {} }, res, 'health');
  assert.equal(res.body.result.ok, true);

  res = fakeRes();
  await handle({ method: 'POST', headers: {}, body: {} }, res, 'createGroup');
  assert.equal(res.statusCode, 401);

  res = fakeRes();
  await handle({ method: 'POST', headers: { authorization: 'Bearer expired' }, body: {} }, res, 'createGroup');
  assert.equal(res.statusCode, 401);

  res = fakeRes();
  await handle({ method: 'POST', headers: { authorization: 'Bearer good-token' }, body: {} }, res, 'toString');
  assert.equal(res.statusCode, 404);

  res = fakeRes();
  await handle(
    { method: 'POST', headers: { authorization: 'Bearer good-token' }, body: '{"name":"x","contributionAmount":5}' },
    res,
    'createGroup',
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error.message, /at least 3/);

  res = fakeRes();
  await handle(
    { method: 'POST', headers: { authorization: 'Bearer good-token' }, body: { name: 'Via HTTP', contributionAmount: 250 } },
    res,
    'createGroup',
  );
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.result.groupId);
});
