// Backend-owned $99.99 rebuy: queue + card rotation + detached worker.
//
// After EVERY successful card purchase the flow calls scheduleRebuy(email, { cardNumber }) which
//   - consumes the card that just paid (removed from the cards list in ui-state.json)
//   - appends { email, fireAt } to rebuy-queue.json  (fireAt = now + settings.rebuy.delaySeconds, default 300s)
//   - makes sure the detached rebuy-worker.mjs process is running
// rebuy-worker.mjs polls rebuy-queue.json and, when an entry is due, picks the NEXT card from the
// rotation (card-rotation.json, same pointer the GUI uses) and runs resume.mjs with CC_REBUY=1 —
// no GUI, no CLI needed. The Monday-morning GUI is only a viewer/editor for the same files.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSettings } from './vision.mjs';
import { parseCards, maskCard } from './cards.mjs';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const QUEUE_PATH = path.join(ROOT, 'rebuy-queue.json');
export const WORKER_PATH = path.join(ROOT, 'rebuy-worker.mjs');
export const PID_PATH = path.join(ROOT, 'rebuy-worker.pid');
const ROTATION_PATH = path.join(ROOT, 'card-rotation.json');
const UI_STATE_PATH = path.join(ROOT, 'ui-state.json');
const LOG_DIR = path.join(ROOT, 'logs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- queue (SQLite source of truth + rebuy-queue.json mirror for the GUI) ----------------
// node:sqlite (built into Node 22+) gives an atomic claim (`UPDATE … WHERE claimed_by IS NULL`) so two processes
// (worker + GUI + ensureWorker spawns) can never fire the same entry twice. JSON is still written on every change
// because ui.swift reads rebuy-queue.json for display.
const DB_PATH = path.join(ROOT, 'rebuy-queue.db');
let _qdb;
function qdb() {
  if (_qdb !== undefined) return _qdb;
  try {
    const { DatabaseSync } = require2('node:sqlite');
    const db = new DatabaseSync(DB_PATH);
    db.exec(
      'CREATE TABLE IF NOT EXISTS rebuy_queue (email TEXT PRIMARY KEY, fire_at REAL NOT NULL, idx INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, claimed_by INTEGER, lease_until REAL)'
    );
    _qdb = db;
    // one-time migration of the JSON queue
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM rebuy_queue').get().n;
      if (!n) {
        const old = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
        if (Array.isArray(old) && old.length) writeQueue(old);
      }
    } catch {}
  } catch {
    _qdb = null;   // fall back to the JSON file
  }
  return _qdb;
}
// require() inside an ESM file for the optional builtin
import { createRequire } from 'node:module';
const require2 = createRequire(import.meta.url);

const rowToEntry = (r) => {
  const e = { email: r.email, fireAt: Number(r.fire_at) || 0, idx: Number(r.idx) || 0, attempts: Number(r.attempts) || 0 };
  if (r.claimed_by) e.claimedBy = Number(r.claimed_by);
  if (r.lease_until) e.leaseUntil = Number(r.lease_until);
  return e;
};

export function readQueue() {
  const d = qdb();
  if (d) {
    try {
      return d.prepare('SELECT email, fire_at, idx, attempts, claimed_by, lease_until FROM rebuy_queue ORDER BY fire_at, email').all().map(rowToEntry);
    } catch {}
  }
  try {
    const j = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch { return []; }
}

export function writeQueue(arr) {
  const list = Array.isArray(arr) ? arr : [];
  // JSON mirror first (GUI reads it; tmp+rename is atomic)
  try {
    const tmp = QUEUE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, QUEUE_PATH);
  } catch {}
  const d = qdb();
  if (!d) return;
  try {
    d.exec('BEGIN IMMEDIATE');
    d.exec('DELETE FROM rebuy_queue');
    const ins = d.prepare('INSERT OR REPLACE INTO rebuy_queue (email, fire_at, idx, attempts, claimed_by, lease_until) VALUES (?, ?, ?, ?, ?, ?)');
    for (const e of list) {
      if (!e || !e.email) continue;
      ins.run(String(e.email), Number(e.fireAt) || 0, Number(e.idx) || 0, Number(e.attempts) || 0, e.claimedBy ? Number(e.claimedBy) : null, Number(e.leaseUntil) || null);
    }
    d.exec('COMMIT');
  } catch {
    try { d.exec('ROLLBACK'); } catch {}
  }
}

/** ATOMIC claim: returns true when THIS process won the claim for that entry (null if SQLite is unavailable). */
export function claimQueueEntry(email, fireAt, claimedBy, leaseUntil) {
  const d = qdb();
  if (!d) return null;
  try {
    const r = d.prepare('UPDATE rebuy_queue SET claimed_by = ?, lease_until = ? WHERE email = ? AND fire_at = ? AND (claimed_by IS NULL)').run(Number(claimedBy), Number(leaseUntil) || null, String(email), Number(fireAt) || 0);
    return r.changes > 0;
  } catch { return false; }
}
export function renewQueueLease(email, leaseUntil) {
  const d = qdb();
  if (!d) return;
  try { d.prepare('UPDATE rebuy_queue SET lease_until = ? WHERE email = ? AND claimed_by IS NOT NULL').run(Number(leaseUntil) || null, String(email)); } catch {}
}

export function rebuyConfig() {
  let s = {};
  try { s = loadSettings(); } catch {}
  const r = s.rebuy || {};
  return { enabled: r.enabled !== false, delaySeconds: Number(r.delaySeconds ?? 300), maxRetries: Number(r.maxRetries ?? 1), retrySeconds: Number(r.retrySeconds ?? 60), staleAfterSeconds: Number(r.staleAfterSeconds ?? 1800) };
}

// ---------------- cards (same files the GUI edits) ----------------
/** Cards list: settings.cards (if provided) → ui-state.json "cards" text box. */
export function cardsList() {
  try {
    const s = loadSettings();
    if (Array.isArray(s.cards) && s.cards.length) return s.cards;
  } catch {}
  try {
    const ui = JSON.parse(fs.readFileSync(UI_STATE_PATH, 'utf8'));
    if (ui && typeof ui.cards === 'string' && ui.cards.trim()) return parseCards(ui.cards);
  } catch {}
  return [];
}

function readRotation() {
  try { return JSON.parse(fs.readFileSync(ROTATION_PATH, 'utf8')) || {}; } catch { return {}; }
}
function writeRotation(o) { try { fs.writeFileSync(ROTATION_PATH, JSON.stringify(o)); } catch {} }

/** Next card per the shared rotation pointer. Advances the pointer (same semantics as pickCardForSession in ui.swift). */
export function nextRotationCard() {
  const cards = cardsList();
  if (!cards.length) return null;
  const rot = readRotation();
  const start = Number.isFinite(Number(rot.next)) ? Number(rot.next) : 0;
  const idx = ((start % cards.length) + cards.length) % cards.length;
  const c = cards[idx];
  writeRotation({ next: idx + 1, last: maskCard(c), lastNumber: c.number });
  return { card: c, index: idx, remaining: cards.length };
}

// ---------------- card claims (single-writer card ownership) ----------------
// cards-claimed.json: { "<card number>": { email, at } } — a card is CLAIMED by the account it is bound to so no
// other account/session (GUI or worker) can be handed the same card again. Released when the card is consumed
// (paid / hard decline) or the session is recycled.
const CLAIMS_PATH = path.join(ROOT, 'cards-claimed.json');
export function readClaims() {
  try { return JSON.parse(fs.readFileSync(CLAIMS_PATH, 'utf8')) || {}; } catch { return {}; }
}
function writeClaims(c) { try { fs.writeFileSync(CLAIMS_PATH, JSON.stringify(c, null, 2)); } catch {} }
export function claimCard(number, email) {
  if (!number) return;
  const c = readClaims();
  // ONE card per account: claiming a new card releases the account's earlier (orphaned) claims
  // (a session that was retried used to claim 4849 and then 7651, leaving 4849 claimed forever & unused)
  for (const [n, cl] of Object.entries(c)) if (email && cl && cl.email === email && n !== String(number)) delete c[n];
  c[String(number)] = { email: email || null, at: new Date().toISOString() };
  writeClaims(c);
}
export function releaseCard(number) {
  const c = readClaims();
  if (c[String(number)]) { delete c[String(number)]; writeClaims(c); }
}
/** claimed by someone OTHER than `email`? */
export function isCardClaimed(number, email) {
  const c = readClaims()[String(number)];
  return Boolean(c) && (!email || c.email !== email);
}
/** Next card in the rotation that is not claimed by another account. */
export function nextUnclaimedCard(email) {
  const cards = cardsList();
  if (!cards.length) return null;
  for (let i = 0; i < cards.length; i++) {
    const pick = nextRotationCard();
    if (!pick) return null;
    if (!isCardClaimed(pick.card.number, email)) return pick.card;
  }
  return null;
}

/** The card bound to this account (state/<email>.json card) — 1 card per account, rebuys reuse it. */
export function accountCard(email) {
  try {
    const f = path.join(ROOT, 'state', String(email || '').replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json');
    const st = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (st && st.card && st.card.number) return st.card;
  } catch {}
  return null;
}

export function readState(email) {
  try {
    const f = path.join(ROOT, 'state', String(email || '').replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json');
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch { return null; }
}

/**
 * Mark the account as DONE (card declined): the automation has no control over it any more — it stays out of
 * the rebuy queue and its window is never touched again. The topped-up SC stays recorded (flags.topupSC).
 */
export function markDone(email, reason = 'card declined') {
  try {
    const f = path.join(ROOT, 'state', String(email || '').replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json');
    const st = JSON.parse(fs.readFileSync(f, 'utf8'));
    st.flags = { ...(st.flags || {}), done: true };
    st.done = true;
    st.doneReason = reason;
    st.doneAt = new Date().toISOString();
    fs.writeFileSync(f, JSON.stringify(st, null, 2));
    // drop any pending queue entry for this account — its job is done
    writeQueue(readQueue().filter((e) => e.email !== email));
    return st;
  } catch { return null; }
}

/** True when this account has completed at least one $99.99 purchase. */
export function hasPurchased(email) {
  const st = readState(email);
  if (!st) return false;
  if (st.flags && st.flags.cardsPaid) return true;
  const ok = st.goalInfo && st.goalInfo.cardPurchase && st.goalInfo.cardPurchase.ok;
  return Boolean(ok);
}

/** Point the rotation back at this card (technical failure -> retry the same card). */
export function keepCard(number) {
  const cards = cardsList();
  const idx = cards.findIndex((c) => c.number === String(number));
  if (idx < 0) return;
  writeRotation({ next: idx, last: maskCard(cards[idx]), lastNumber: cards[idx].number });
}

/** Remove a consumed card from the cards list (ui-state.json) and move the pointer to the following card. */
export function consumeCard(number) {
  try {
    const ui = JSON.parse(fs.readFileSync(UI_STATE_PATH, 'utf8'));
    if (!ui || typeof ui.cards !== 'string') return;
    const lines = ui.cards.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let removedIdx = -1;
    const kept = [];
    for (const l of lines) {
      const digits = (l.split('|')[0] || '').replace(/\D/g, '');
      if (removedIdx < 0 && digits === String(number)) { removedIdx = kept.length; continue; }
      kept.push(l);
    }
    if (removedIdx < 0) return;
    ui.cards = kept.join('\n');
    const tmp = UI_STATE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(ui, null, 2));
    fs.renameSync(tmp, UI_STATE_PATH);
    writeRotation({ next: kept.length ? removedIdx % kept.length : 0 });
    releaseCard(number);   // consumed → free the claim (re-adding the same number to the list works again)
  } catch {}
}

// ---------------- leases + retry backoff ----------------
export const LEASE_S = 720;   // a claimed entry is leased 12 min (flow.maxSeconds=480 + profile restart slack)
export const STALE_AFTER_S = 1800;   // an unclaimed entry overdue by more than this is stale (nothing was running)

/**
 * Drop STALE queue entries: unclaimed, and their fireAt passed long ago (e.g. the worker was stopped for hours).
 * Without this, pressing START later revives the worker which immediately resumes the old account from the queue.
 * Returns the number of entries dropped (mutates q).
 */
export function dropStaleEntries(q, { now = Date.now(), staleSec = STALE_AFTER_S, log = () => {} } = {}) {
  let dropped = 0;
  for (let i = q.length - 1; i >= 0; i--) {
    const e = q[i];
    if (!e || !e.email || e.claimedBy) continue;   // claimed = a run owns it, lease logic handles it
    const overdue = now - (Number(e.fireAt) || 0) * 1000;
    if (overdue > staleSec * 1000) {
      log(`[stale] ${e.email} → dropped (queued ${Math.round(overdue / 60000)} min ago, attempts ${e.attempts || 0}) — nothing was running`);
      q.splice(i, 1);
      dropped++;
    }
  }
  return dropped;
}

/**
 * Queue lease housekeeping (mutates the entries in place):
 *   - a claim whose run is still alive gets its lease renewed
 *   - a claim whose lease expired and whose run is gone is REQUEUED (worker crashed mid-run ⇒ no stranded job)
 * Returns true when the queue changed and should be written.
 */
export function renewAndReapLeases(q, { alive = new Set(), now = Date.now(), leaseSec = LEASE_S, log = () => {} } = {}) {
  let dirty = false;
  for (const e of q) {
    if (!e || !e.email || !e.claimedBy) continue;
    if (alive.has(e.email)) {
      const until = Math.round(now / 1000) + leaseSec;
      if (e.leaseUntil !== until) { e.leaseUntil = until; dirty = true; }
      continue;
    }
    if ((Number(e.leaseUntil) || 0) * 1000 <= now) {
      log(`[lease] ${e.email} → lease expired (claim ${e.claimedBy} never finished) → requeued`);
      delete e.claimedBy;
      delete e.leaseUntil;
      dirty = true;
    }
  }
  return dirty;
}

/** Exponential backoff with jitter: retrySeconds → 2x → 4x … capped at 10 min (15s floor). */
export function backoffSeconds(attempts, retrySeconds = 60, rand = Math.random) {
  const base = Math.max(15, Number(retrySeconds) || 60);
  const exp = Math.min(600, base * Math.pow(2, Math.min(Math.max(0, Number(attempts) - 1), 4)));
  return Math.max(15, Math.round(exp * (0.85 + rand() * 0.3)));
}

// ---------------- worker process ----------------
export function workerPid() {
  try {
    const pid = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
    if (!pid) return 0;
    try { process.kill(pid, 0); return pid; } catch { return 0; }
  } catch { return 0; }
}

/** Make sure the detached rebuy worker is running. Safe to call from any process. */
export function ensureWorker() {
  ensureKeeper();   // the HUD keeper always runs alongside the worker (banner present in every browser window)
  const alive = workerPid();
  if (alive) return alive;
  try {
    const child = spawn(process.execPath, [WORKER_PATH], { cwd: ROOT, detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    return child.pid;
  } catch { return 0; }
}

export const KEEPER_PATH = path.join(ROOT, 'tools', 'hud-keeper.mjs');
const KEEPER_PID = path.join(ROOT, 'hud-keeper.pid');
function keeperPid() {
  try {
    const pid = Number(fs.readFileSync(KEEPER_PID, 'utf8').trim());
    if (!pid) return 0;
    try { process.kill(pid, 0); return pid; } catch { return 0; }
  } catch { return 0; }
}

/** Make sure the detached HUD keeper (tools/hud-keeper.mjs) is running — keeps the in-page status pill present
 *  in every running Vision profile browser (survives reloads and flow exits). Safe to call from any process. */
export function ensureKeeper() {
  const alive = keeperPid();
  if (alive) return alive;
  try {
    const child = spawn(process.execPath, [KEEPER_PATH], { cwd: ROOT, detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    return child.pid;
  } catch { return 0; }
}

/** Queue a rebuy for this account `delaySeconds` from now (default settings.rebuy.delaySeconds = 300). */
export function scheduleRebuy(email, { delaySec, cardNumber, consume = true } = {}) {
  if (!email) return null;
  const cfg = rebuyConfig();
  if (!cfg.enabled) return null;
  const delay = Number.isFinite(Number(delaySec)) && delaySec !== undefined ? Number(delaySec) : cfg.delaySeconds;
  if (consume && cardNumber) consumeCard(cardNumber);
  const q = readQueue().filter((e) => e.email !== email);
  const entry = { email, fireAt: Math.round((Date.now() + delay * 1000) / 100) / 10, idx: q.length, attempts: 0 };
  q.push(entry);
  writeQueue(q);
  ensureWorker();
  return { ...entry, delaySeconds: delay };
}

/** Append a line to logs/rebuy.log (and stdout). */
export function rebuyLog(line) {
  const s = `${new Date().toISOString().slice(11, 19)} [rebuy] ${line}`;
  console.log(s);
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(path.join(LOG_DIR, 'rebuy.log'), s + '\n'); } catch {}
}
