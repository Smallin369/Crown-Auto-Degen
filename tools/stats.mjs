#!/usr/bin/env node
// Aggregate logs/events.jsonl (written by lib/events.mjs from resume.mjs / signup.mjs / flow.mjs).
//
//   node tools/stats.mjs            # human report
//   node tools/stats.mjs --json     # raw aggregate
//   node tools/stats.mjs --since 24 # only the last 24h
//
// Answers the questions we kept hand-parsing the logs for:
//   run success rate · outcome mix · where the time goes (p50/p95 per state) · failure reasons · per-card results
import { readEvents } from '../lib/events.mjs';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const sinceH = args.includes('--since') ? Number(args[args.indexOf('--since') + 1]) : null;
const cutoff = sinceH ? Date.now() - sinceH * 3600 * 1000 : 0;

const evs = readEvents().filter((e) => !cutoff || Date.parse(e.ts) >= cutoff);
if (!evs.length) {
  console.log('no events yet in logs/events.jsonl');
  process.exit(0);
}

const runs = new Map(); // run -> {email, source, start, end, outcomes...}
const stateMs = new Map(); // state -> [ms...]
const purchaseReasons = new Map();
const cards = new Map(); // last4 -> {ok, fail}

const q = (arr, p) => {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
};
const bump = (m, k, v = 1) => m.set(k, (m.get(k) || 0) + v);

for (const e of evs) {
  if (!e.run) continue;
  if (!runs.has(e.run)) runs.set(e.run, { run: e.run, email: e.email, source: e.source });
  const r = runs.get(e.run);
  if (e.event === 'run_start') r.start = e.ts;
  if (e.event === 'state') {
    if (e.prev && Number.isFinite(e.ms) && e.ms >= 0 && e.ms < 10 * 60 * 1000) {
      if (!stateMs.has(e.prev)) stateMs.set(e.prev, []);
      stateMs.get(e.prev).push(e.ms);
    }
  }
  if (e.event === 'purchase') {
    bump(purchaseReasons, `${e.ok ? 'OK' : e.reason || 'fail'}`);
    const k = e.cardLast4 || '????';
    if (!cards.has(k)) cards.set(k, { ok: 0, fail: 0 });
    cards.get(k)[e.ok ? 'ok' : 'fail']++;
  }
  if (e.event === 'run_end') {
    r.end = e.ts;
    r.ok = e.ok;
    r.purchaseOk = e.purchaseOk;
    r.outcome = e.outcome;
    r.reason = e.reason;
    r.ms = e.ms;
    r.cardLast4 = e.cardLast4;
  }
}

const runList = [...runs.values()];
const ended = runList.filter((r) => r.outcome);
const succ = ended.filter((r) => r.purchaseOk);
const outcomes = new Map();
for (const r of ended) bump(outcomes, r.outcome);

const report = {
  since: cutoff ? new Date(cutoff).toISOString() : null,
  runs: runList.length,
  ended: ended.length,
  purchased: succ.length,
  purchaseRate: ended.length ? Number((succ.length / ended.length).toFixed(3)) : 0,
  outcomes: Object.fromEntries([...outcomes.entries()].sort((a, b) => b[1] - a[1])),
  runDurationMs: { p50: q(ended.map((r) => r.ms || 0), 50), p95: q(ended.map((r) => r.ms || 0), 95), n: ended.length },
  stateMs: Object.fromEntries(
    [...stateMs.entries()]
      .map(([k, v]) => [k, { n: v.length, p50: Math.round(q(v, 50)), p95: Math.round(q(v, 95)), max: Math.round(Math.max(...v)) }])
      .sort((a, b) => b[1].p95 - a[1].p95)
  ),
  purchaseReasons: Object.fromEntries([...purchaseReasons.entries()].sort((a, b) => b[1] - a[1])),
  cards: Object.fromEntries([...cards.entries()].sort((a, b) => b[1].ok + b[1].fail - (a[1].ok + a[1].fail))),
  lastRuns: runList
    .filter((r) => r.outcome)
    .slice(-10)
    .map((r) => ({ ts: r.end, email: r.email, source: r.source, outcome: r.outcome, reason: r.reason, ms: r.ms, card: r.cardLast4 })),
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const s = (ms) => (ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms');
console.log(`\n=== automation stats${report.since ? ` (since ${report.since})` : ''} ===`);
console.log(`runs ${report.ended}/${report.runs} ended · purchases ${report.purchased} (${(report.purchaseRate * 100).toFixed(0)}%) · run duration p50 ${s(report.runDurationMs.p50)} p95 ${s(report.runDurationMs.p95)}`);
console.log('outcomes:', Object.entries(report.outcomes).map(([k, v]) => `${k}=${v}`).join('  ') || '-');
console.log('\n--- time per state (p50 / p95 / max) ---');
for (const [k, v] of Object.entries(report.stateMs)) console.log(`  ${k.padEnd(18)} n=${String(v.n).padEnd(4)} p50 ${s(v.p50).padStart(6)}  p95 ${s(v.p95).padStart(6)}  max ${s(v.max).padStart(6)}`);
console.log('\n--- purchase attempts ---');
console.log('  ' + (Object.entries(report.purchaseReasons).map(([k, v]) => `${k}=${v}`).join('  ') || '-'));
console.log('\n--- cards ---');
for (const [k, v] of Object.entries(report.cards)) console.log(`  •••• ${k}  ok=${v.ok} fail=${v.fail}`);
console.log('\n--- last runs ---');
for (const r of report.lastRuns) console.log(`  ${r.ts.slice(11, 19)} ${r.source || ''} ${r.email} → ${r.outcome}${r.reason ? ' (' + r.reason + ')' : ''} ${s(r.ms || 0)}`);
console.log();
