// Structured JSONL event stream (one line per event) → tools/stats.mjs aggregates it.
// Event shapes:
//   { ts, run, email, source, event: 'run_start', stage }
//   { ts, run, email, event: 'state', state, prev, ms }            (ms = time spent in `prev` state)
//   { ts, run, email, event: 'purchase', ok, cardLast4, reason, ms }
//   { ts, run, email, event: 'run_end', ok, outcome, purchaseOk, cardLast4, reason, ms, goalOk }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const EVENTS_PATH = path.join(ROOT, 'logs', 'events.jsonl');

export function emitEvent(evt) {
  try {
    fs.mkdirSync(path.dirname(EVENTS_PATH), { recursive: true });
    fs.appendFileSync(EVENTS_PATH, JSON.stringify({ ts: new Date().toISOString(), ...evt }) + '\n');
  } catch {}
}

export function readEvents() {
  try {
    return fs
      .readFileSync(EVENTS_PATH, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}
