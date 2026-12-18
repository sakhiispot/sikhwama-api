'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../lib/ledger');

test('toCents converts emalangeni to whole cents', () => {
  assert.equal(L.toCents(500), 50000);
  assert.equal(L.toCents('12.345'), 1235);
  assert.equal(L.toCents(0.1 + 0.2), 30);
  assert.throws(() => L.toCents(0), L.RuleError);
  assert.throws(() => L.toCents(-5), L.RuleError);
  assert.throws(() => L.toCents('abc'), L.RuleError);
  assert.throws(() => L.toCents(2000000), L.RuleError);
});

test('formatCents shows emalangeni with thousands separators', () => {
  assert.equal(L.formatCents(50000), 'E500.00');
  assert.equal(L.formatCents(123456789), 'E1,234,567.89');
  assert.equal(L.formatCents(5), 'E0.05');
});

test('period must be YYYY-MM', () => {
  assert.equal(L.assertPeriod('2026-12'), '2026-12');
  assert.throws(() => L.assertPeriod('2026-13'), L.RuleError);
  assert.throws(() => L.assertPeriod('Dec 2026'), L.RuleError);
});

test('cleanText trims and checks length', () => {
  assert.equal(L.cleanText('  Bomake   Stokvel ', 3, 60, 'Name'), 'Bomake Stokvel');
  assert.throws(() => L.cleanText('ab', 3, 60, 'Name'), L.RuleError);
  assert.throws(() => L.cleanText(42, 3, 60, 'Name'), L.RuleError);
});

test('loan total adds simple interest', () => {
  assert.equal(L.loanTotalDue(100000, 10), 110000);
  assert.equal(L.loanTotalDue(33333, 15), 38333);
  assert.throws(() => L.validateInterestRate(60), L.RuleError);
});

test('treasurer can confirm someone else, not themselves', () => {
  const contribution = { memberId: 'thandi', status: 'pending' };
  assert.doesNotThrow(() => L.assertCanConfirm({ actorId: 'sipho', actorRole: 'treasurer', contribution }));
  assert.throws(
    () => L.assertCanConfirm({ actorId: 'thandi', actorRole: 'treasurer', contribution }),
    /own contribution/,
  );
  assert.throws(() => L.assertCanConfirm({ actorId: 'sipho', actorRole: 'member', contribution }), /treasurer/);
  assert.throws(
    () => L.assertCanConfirm({ actorId: 'sipho', actorRole: 'chair', contribution: { ...contribution, status: 'confirmed' } }),
    /already/,
  );
});

test('a payout needs the required number of approvals', () => {
  const request = { status: 'pending', createdBy: 'treasurer1', beneficiaryId: 'member1', approvals: [] };
  const first = L.applyApproval({ request, actorId: 'chair1', actorRole: 'chair', approve: true, approvalsRequired: 2 });
  assert.deepEqual(first, { status: 'pending', approvals: ['chair1'] });

  const second = L.applyApproval({
    request: { ...request, approvals: first.approvals },
    actorId: 'sec1',
    actorRole: 'secretary',
    approve: true,
    approvalsRequired: 2,
  });
  assert.equal(second.status, 'approved');
});

test('approval rules block conflicts of interest and double votes', () => {
  const request = { status: 'pending', createdBy: 'treasurer1', beneficiaryId: 'chair1', approvals: ['sec1'] };
  const base = { request, approve: true, approvalsRequired: 2 };
  assert.throws(() => L.applyApproval({ ...base, actorId: 'treasurer1', actorRole: 'treasurer' }), /created this request/);
  assert.throws(() => L.applyApproval({ ...base, actorId: 'chair1', actorRole: 'chair' }), /yourself/);
  assert.throws(() => L.applyApproval({ ...base, actorId: 'sec1', actorRole: 'secretary' }), /already approved/);
  assert.throws(() => L.applyApproval({ ...base, actorId: 'm1', actorRole: 'member' }), /committee/);
  assert.throws(
    () => L.applyApproval({ ...base, request: { ...request, status: 'approved' }, actorId: 'x', actorRole: 'chair' }),
    /already been decided/,
  );
});

test('one rejection rejects the request', () => {
  const request = { status: 'pending', createdBy: 'a', beneficiaryId: 'b', approvals: [] };
  const out = L.applyApproval({ request, actorId: 'c', actorRole: 'chair', approve: false, approvalsRequired: 2 });
  assert.equal(out.status, 'rejected');
});

test('eligible approvers exclude creator and beneficiary', () => {
  const roles = { a: 'chair', b: 'treasurer', c: 'secretary', d: 'member' };
  assert.deepEqual(L.eligibleApprovers(roles, 'b', 'a'), ['c']);
  assert.deepEqual(L.eligibleApprovers(roles, 'b', 'd').sort(), ['a', 'c']);
});

test('share-out is proportional and adds up exactly to the balance', () => {
  const shares = L.computeShareOut({ a: 60000, b: 60000, c: 30000 }, 165000);
  const byId = Object.fromEntries(shares.map((s) => [s.memberId, s.shareCents]));
  assert.deepEqual(byId, { a: 66000, b: 66000, c: 33000 });

  const uneven = L.computeShareOut({ a: 1, b: 1, c: 1 }, 100);
  assert.equal(uneven.reduce((s, r) => s + r.shareCents, 0), 100);

  const big = L.computeShareOut({ a: 99999999, b: 1 }, 100000000);
  assert.equal(big.reduce((s, r) => s + r.shareCents, 0), 100000000);

  assert.deepEqual(L.computeShareOut({}, 5000), []);
  assert.deepEqual(L.computeShareOut({ a: 1000 }, -50), [{ memberId: 'a', contributedCents: 1000, shareCents: 0 }]);
});

test('invite codes are 6 unambiguous characters', () => {
  for (let i = 0; i < 200; i++) {
    assert.match(L.generateInviteCode(), /^[A-HJ-NP-Z2-9]{6}$/);
  }
  assert.equal(L.generateInviteCode(() => 0), 'AAAAAA');
});

test('ledger direction', () => {
  assert.equal(L.direction('contribution'), 'in');
  assert.equal(L.direction('loan_repayment'), 'in');
  assert.equal(L.direction('payout'), 'out');
  assert.throws(() => L.direction('gift'), L.RuleError);
});
