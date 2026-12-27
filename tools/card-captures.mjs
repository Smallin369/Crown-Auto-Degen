#!/usr/bin/env node
// Inspect standby evidence captured around card purchases.
//   node tools/card-captures.mjs            → list recent events
//   node tools/card-captures.mjs --success  → only successful captures
import fs from 'node:fs';
import path from 'node:path';

const file = path.resolve(process.cwd(), 'captures', 'card-events.jsonl');
if (!fs.existsSync(file)) { console.log('no captures yet — they appear here when a card attempt finishes (success / declined / timeout)'); process.exit(0); }
const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
const only = process.argv.includes('--success') ? lines.filter((l) => { try { return JSON.parse(l).ok; } catch { return false; } }) : lines;
if (!only.length) { console.log('no matching captures'); process.exit(0); }
for (const l of only.slice(-20)) {
  try {
    const e = JSON.parse(l);
    console.log(`${e.ts}  ${String(e.label).padEnd(9)}  ${e.card || ''}  ${e.ok ? 'OK' : (e.reason || '')}  ${e.dir}`);
  } catch {}
}
const last = JSON.parse(only[only.length - 1]);
console.log('\nlatest: captures/' + last.dir);
if (last.net?.length) for (const n of last.net.slice(-10)) console.log(`  net ${n.status} ${n.url}${n.body ? '  ' + n.body : ''}`);
