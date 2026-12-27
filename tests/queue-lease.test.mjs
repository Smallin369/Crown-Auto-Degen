// Unit tests for the queue lease + retry backoff policy (node --test tests/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renewAndReapLeases, backoffSeconds, dropStaleEntries, LEASE_S } from '../lib/rebuy.mjs';

const NOW = 1_798_220_000_000; // fixed clock (ms)

test('renewAndReapLeases: an expired claim with no live run is requeued', () => {
  const q = [{ email: 'a@b.com', fireAt: 1, claimedBy: 123, leaseUntil: Math.round(NOW / 1000) - 5 }];
  const dirty = renewAndReapLeases(q, { now: NOW, alive: new Set() });
  assert.equal(dirty, true);
  assert.equal(q[0].claimedBy, undefined);
  assert.equal(q[0].leaseUntil, undefined);
  assert.equal(q[0].email, 'a@b.com');
});

test('renewAndReapLeases: a live claim keeps its lease (renewed into the future)', () => {
  const q = [{ email: 'a@b.com', fireAt: 1, claimedBy: 123, leaseUntil: Math.round(NOW / 1000) - 5 }];
  const dirty = renewAndReapLeases(q, { now: NOW, alive: new Set(['a@b.com']) });
  assert.equal(dirty, true);
  assert.equal(q[0].claimedBy, 123);
  assert.equal(q[0].leaseUntil, Math.round(NOW / 1000) + LEASE_S);
});

test('renewAndReapLeases: an unexpired claim is left alone; unclaimed entries untouched', () => {
  const q = [
    { email: 'a@b.com', fireAt: 1, claimedBy: 123, leaseUntil: Math.round(NOW / 1000) + 60 },
    { email: 'c@d.com', fireAt: 2, attempts: 1 },
  ];
  const dirty = renewAndReapLeases(q, { now: NOW, alive: new Set() });
  assert.equal(dirty, false);
  assert.equal(q[0].claimedBy, 123);
  assert.equal(q[1].claimedBy, undefined);
});

test('backoffSeconds: exponential growth, capped at 10 min, jittered ±15%', () => {
  const lo = backoffSeconds(1, 60, () => 0);
  const mid = backoffSeconds(1, 60, () => 0.5);
  const hi = backoffSeconds(1, 60, () => 1);
  assert.ok(lo >= 51 && lo <= 60, `lo=${lo}`);
  assert.ok(mid >= 60 && mid <= 70, `mid=${mid}`);
  assert.ok(hi >= 69 && hi <= 70, `hi=${hi}`);
  // growth
  assert.ok(backoffSeconds(2, 60, () => 0.5) > backoffSeconds(1, 60, () => 0.5));
  assert.ok(backoffSeconds(3, 60, () => 0.5) > backoffSeconds(2, 60, () => 0.5));
  // cap (10 min * 1.15 jitter)
  assert.ok(backoffSeconds(20, 60, () => 1) <= 690);
  // floor
  assert.ok(backoffSeconds(1, 1, () => 0) >= 12);
});

test('dropStaleEntries: an entry overdue past the window is dropped, a fresh one is kept, claimed ones are untouched', () => {
  const now = NOW;
  const q = [
    { email: 'old@x.com', fireAt: Math.round(NOW / 1000) - 7200, attempts: 8 },          // 2h overdue → stale
    { email: 'fresh@x.com', fireAt: Math.round(NOW / 1000) - 60, attempts: 1 },          // 1 min overdue → kept
    { email: 'claimed@x.com', fireAt: Math.round(NOW / 1000) - 7200, claimedBy: 42, leaseUntil: Math.round(NOW / 1000) + 60 },
  ];
  const dropped = dropStaleEntries(q, { now, staleSec: 1800 });
  assert.equal(dropped, 1);
  assert.deepEqual(q.map((e) => e.email), ['fresh@x.com', 'claimed@x.com']);
});
