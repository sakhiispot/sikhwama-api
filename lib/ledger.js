'use strict';

/**
 * Pure business rules for Sikhwama.
 * No Firebase imports here, so every rule can be unit-tested with `npm test`.
 * All money is stored as whole cents (integers) to avoid rounding errors.
 */

const crypto = require('node:crypto');

const ROLES = Object.freeze(['chair', 'treasurer', 'secretary', 'member']);
const COMMITTEE = Object.freeze(['chair', 'treasurer', 'secretary']);
const CONFIRMERS = Object.freeze(['chair', 'treasurer']);
const REQUEST_TYPES = Object.freeze(['payout', 'loan', 'withdrawal']);
const CONTRIBUTION_KINDS = Object.freeze(['contribution', 'loan_repayment']);
const MAX_AMOUNT_CENTS = 100000000; // E1,000,000
const MAX_MEMBERS = 200;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

/** A broken business rule. The backend turns it into a friendly error. */
class RuleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuleError';
  }
}

function toCents(amount) {
  const n = typeof amount === 'string' ? Number(amount) : amount;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new RuleError('Enter a valid amount.');
  }
  const cents = Math.round(n * 100);
  if (cents <= 0) throw new RuleError('Amount must be more than zero.');
  if (cents > MAX_AMOUNT_CENTS) throw new RuleError('Amount is too large.');
  return cents;
}

function formatCents(cents) {
  const [whole, dec] = (Math.round(cents) / 100).toFixed(2).split('.');
  return `E${whole.replace(/\B(?=(\d{3})+$)/g, ',')}.${dec}`;
}

function cleanText(value, min, max, label) {
  if (typeof value !== 'string') throw new RuleError(`${label} is required.`);
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length < min) throw new RuleError(`${label} must be at least ${min} characters.`);
  if (text.length > max) throw new RuleError(`${label} must be at most ${max} characters.`);
  return text;
}

function cleanId(value, label = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new RuleError(`Invalid ${label}.`);
  }
  return value;
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new RuleError(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

const assertRole = (r) => oneOf(r, ROLES, 'Role');
const assertKind = (k) => oneOf(k, CONTRIBUTION_KINDS, 'Contribution type');
const assertRequestType = (t) => oneOf(t, REQUEST_TYPES, 'Request type');

/** Period is the month a contribution is for, e.g. "2026-12". */
function assertPeriod(period) {
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new RuleError('Period must look like 2026-12.');
  }
  return period;
}

function validateApprovalsRequired(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 5) {
    throw new RuleError('Approvals required must be between 1 and 5.');
  }
  return n;
}

function validateInterestRate(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 50) {
    throw new RuleError('Interest rate must be between 0% and 50%.');
  }
  return Math.round(n * 100) / 100;
}

function loanTotalDue(principalCents, ratePercent) {
  return principalCents + Math.round((principalCents * ratePercent) / 100);
}

function committeeIds(roles) {
  return Object.entries(roles || {})
    .filter(([, role]) => COMMITTEE.includes(role))
    .map(([uid]) => uid);
}

function confirmerIds(roles) {
  return Object.entries(roles || {})
    .filter(([, role]) => CONFIRMERS.includes(role))
    .map(([uid]) => uid);
}

/** Committee members who may approve a request: not the creator, not the person being paid. */
function eligibleApprovers(roles, createdBy, beneficiaryId) {
  return committeeIds(roles).filter((uid) => uid !== createdBy && uid !== beneficiaryId);
}

/** Only the treasurer or chair can confirm, never their own payment, and only once. */
function assertCanConfirm({ actorId, actorRole, contribution }) {
  if (!CONFIRMERS.includes(actorRole)) {
    throw new RuleError('Only the treasurer or chairperson can confirm contributions.');
  }
  if (contribution.status !== 'pending') {
    throw new RuleError('This contribution has already been reviewed.');
  }
  if (contribution.memberId === actorId) {
    throw new RuleError('You cannot confirm your own contribution. Ask another committee member.');
  }
}

/**
 * Applies one committee member's vote to a payout/loan/withdrawal request.
 * Returns the new status ('pending' | 'approved' | 'rejected') and approvals list.
 */
function applyApproval({ request, actorId, actorRole, approve, approvalsRequired }) {
  if (!COMMITTEE.includes(actorRole)) {
    throw new RuleError('Only committee members can approve requests.');
  }
  if (request.status !== 'pending') {
    throw new RuleError('This request has already been decided.');
  }
  if (request.createdBy === actorId) {
    throw new RuleError('You created this request, so someone else must approve it.');
  }
  if (request.beneficiaryId === actorId) {
    throw new RuleError('You cannot approve money being paid to yourself.');
  }
  const approvals = Array.isArray(request.approvals) ? [...request.approvals] : [];
  if (approvals.includes(actorId)) {
    throw new RuleError('You have already approved this request.');
  }
  if (!approve) return { status: 'rejected', approvals };
  approvals.push(actorId);
  const status = approvals.length >= approvalsRequired ? 'approved' : 'pending';
  return { status, approvals };
}

/** +1 for money coming in, -1 for money going out. */
function direction(type) {
  if (CONTRIBUTION_KINDS.includes(type)) return 'in';
  if (REQUEST_TYPES.includes(type)) return 'out';
  throw new RuleError(`Unknown ledger type: ${type}`);
}

/**
 * Splits the group balance between members in proportion to what each contributed.
 * Uses BigInt for exact maths; leftover cents go to the largest remainders,
 * so the shares always add up exactly to the balance.
 */
function computeShareOut(contributedCents, balanceCents) {
  const rows = Object.entries(contributedCents || {})
    .map(([memberId, c]) => ({ memberId, contributedCents: Math.round(Number(c) || 0) }))
    .filter((r) => r.contributedCents > 0);
  const pool = BigInt(Math.max(0, Math.round(balanceCents || 0)));
  const total = BigInt(rows.reduce((s, r) => s + r.contributedCents, 0));
  if (total === 0n) return [];

  let allocated = 0n;
  const work = rows.map((r) => {
    const product = pool * BigInt(r.contributedCents);
    const share = product / total;
    allocated += share;
    return { ...r, share, remainder: product % total };
  });

  let left = pool - allocated;
  [...work]
    .sort((a, b) => (b.remainder > a.remainder ? 1 : b.remainder < a.remainder ? -1 : a.memberId.localeCompare(b.memberId)))
    .forEach((r) => {
      if (left > 0n) {
        r.share += 1n;
        left -= 1n;
      }
    });

  return work
    .map((r) => ({ memberId: r.memberId, contributedCents: r.contributedCents, shareCents: Number(r.share) }))
    .sort((a, b) => b.shareCents - a.shareCents || a.memberId.localeCompare(b.memberId));
}

function generateInviteCode(randomInt = crypto.randomInt) {
  let code = '';
  for (let i = 0; i < 6; i++) code += INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)];
  return code;
}

module.exports = {
  ROLES,
  COMMITTEE,
  CONFIRMERS,
  REQUEST_TYPES,
  CONTRIBUTION_KINDS,
  MAX_MEMBERS,
  RuleError,
  toCents,
  formatCents,
  cleanText,
  cleanId,
  assertRole,
  assertKind,
  assertRequestType,
  assertPeriod,
  validateApprovalsRequired,
  validateInterestRate,
  loanTotalDue,
  committeeIds,
  confirmerIds,
  eligibleApprovers,
  assertCanConfirm,
  applyApproval,
  direction,
  computeShareOut,
  generateInviteCode,
};
