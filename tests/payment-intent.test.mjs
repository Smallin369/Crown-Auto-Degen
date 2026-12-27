// Unit tests for the payment-intent idempotency helpers (node --test tests/).
// These are the pure decisions that stop a duplicate $99.99 submission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { newPaymentIntent, unresolvedIntent, PENDING_WINDOW_MS } from '../lib/flow.mjs';

const card = { number: '4147400256512672', exp: '02/29', cvv: '843' };
const ctxWith = (payment) => ({ profile: { email: 'a@b.com' }, scBalance: 107.5, payment });

test('newPaymentIntent: identity is per attempt, masks the card, records the wallet baseline', () => {
  const i1 = newPaymentIntent(card, { scBalance: 107.5 });
  assert.equal(i1.cardLast4, '2672');
  assert.equal(i1.amount, '99.99');
  assert.equal(i1.attempts, 1);
  assert.equal(i1.status, 'submitting');
  assert.equal(i1.scBefore, 107.5);
  assert.ok(i1.id && i1.submittedAt);

  const i2 = newPaymentIntent(card, { payment: i1 });
  assert.equal(i2.attempts, 2);
  assert.notEqual(i2.id, i1.id);
});

test('unresolvedIntent: pending/submitting/unknown inside the window block a new submission', () => {
  for (const status of ['submitting', 'pending', 'unknown']) {
    const p = newPaymentIntent(card, {});
    p.status = status;
    assert.ok(unresolvedIntent(ctxWith(p)), `${status} must block a resubmit`);
  }
});

test('unresolvedIntent: settled/declined/aborted do NOT block', () => {
  for (const status of ['succeeded', 'declined', 'aborted']) {
    const p = newPaymentIntent(card, {});
    p.status = status;
    assert.equal(unresolvedIntent(ctxWith(p)), null, `${status} must allow a new submission`);
  }
  assert.equal(unresolvedIntent(ctxWith(null)), null);
});

test('unresolvedIntent: a stale intent (past the settle window) no longer blocks', () => {
  const p = newPaymentIntent(card, {});
  p.status = 'pending';
  p.submittedAt = new Date(Date.now() - PENDING_WINDOW_MS - 1000).toISOString();
  assert.equal(unresolvedIntent(ctxWith(p)), null);
});
