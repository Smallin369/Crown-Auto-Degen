// Persistent per-account run state, so the flow can be resumed at ANY point (after a stop, crash, pause, ...
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIR = path.join(ROOT, 'state');

const fileFor = (email) => path.join(DIR, String(email || 'unknown').replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json');

export function loadRunState(email) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(email), 'utf8'));
  } catch {
    return null;
  }
}

export function saveRunState(email, patch = {}) {
  if (!email) return null;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const prev = loadRunState(email) || {};
    const next = { ...prev, ...patch, email, updatedAt: new Date().toISOString() };
    if (patch.ctx) {
      const c = patch.ctx;
      next.flags = {
        tutorialDone: Boolean(c.tutorialDone),
        tutorialChecked: Boolean(c.tutorialChecked),
        phoneVerified: c.phoneVerified,
        billingSubmitted: c.billingSubmitted,
        cardsPaid: Boolean(c.cardsPaid),
        scBalance: c.scBalance !== undefined ? c.scBalance : prev.flags?.scBalance ?? null,
        forceNewCard: Boolean(c.forceNewCard),
        topupSC: c.topupSC !== undefined ? c.topupSC : prev.flags?.topupSC ?? null,
        done: Boolean(c.done) || Boolean(prev.flags?.done),
      };
      next.pva = c.pva ? { id: c.pva.id, number: c.pva.number } : prev.pva || null;
      // the card that paid for this account — one card per account, every rebuy reuses it (saved card on the site)
      if (c.card && c.card.number) next.card = { ...c.card };
      else if (prev.card && !next.card) next.card = prev.card;
      // durable payment intent (idempotency record: one in-flight $99.99 submission per account)
      if (c.payment) next.payment = { ...c.payment };
      else if (prev.payment && !next.payment) next.payment = prev.payment;
      delete next.ctx;
    }
    fs.writeFileSync(fileFor(email), JSON.stringify(next, null, 2));
    return next;
  } catch {
    return null;
  }
}

/** Most recently updated state file (for `node resume.mjs` with no argument). */
export function latestRunState() {
  try {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json'));
    if (!files.length) return null;
    const sorted = files
      .map((f) => ({ f, m: fs.statSync(path.join(DIR, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    const st = JSON.parse(fs.readFileSync(path.join(DIR, sorted[0].f), 'utf8'));
    return st;
  } catch {
    return null;
  }
}

export function listRunStates() {
  try {
    return fs
      .readdirSync(DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  } catch {
    return [];
  }
}

/** Append one compact line per finished session to logs/session-summary.txt. */
export function appendSessionSummary(info = {}) {
  try {
    const dir = path.join(ROOT, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const cards = (info.attempts || []).map((a) => `${a.card}${a.ok ? ' OK' : ' ' + (a.reason || 'fail')}`).join(', ') || '-';
    const line = [
      new Date().toISOString(),
      info.email || '?',
      info.outcome || '?',
      'cards=' + cards,
      'sc=' + (info.scBalance != null ? Number(info.scBalance).toFixed(2) : '?'),
      'proxy=' + (info.proxy || '?'),
      info.durationSec != null ? 'dur=' + Math.round(info.durationSec) + 's' : '',
    ].filter(Boolean).join(' | ');
    fs.appendFileSync(path.join(dir, 'session-summary.txt'), line + '\n');
  } catch {}
}
