#!/usr/bin/env node
// Detached backend worker: fires due $99.99 rebuys AND keeps the automation going after declines.
//
// Owned by the backend (started automatically by lib/rebuy.mjs#scheduleRebuy). No GUI/CLI needed.
//
// Rebuy (5-min timer):
//   - takes the account's OWN card (1 card per account: state/<email>.json `card` — the saved card on the site)
//   - runs `node resume.mjs --email <email>` with CC_REBUY=1, CC_NEW_NUMBER=1, CC_CARDS=[that card]
//   - exit 0  → card paid again → the flow queued the next rebuy 5 min out (same card)
//   - decline → the session/window STAYS OPEN (never closed or deleted); the automation continues with a
//               NEW session (new account) using the NEXT card in the list (lib/session.mjs)
//   - technical failure (payment not loaded, proxy) → retry the same rebuy after retrySeconds (maxRetries)
//
// New session loop: signup → goal → purchase; a session that cannot purchase at all is closed + deleted
// immediately and the loop starts another one with the next card.
//
// Exits by itself ~60s after the queue is empty and nothing is running.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT, PID_PATH, readQueue, writeQueue, accountCard, nextRotationCard, markDone, claimQueueEntry, renewQueueLease,
  rebuyConfig, rebuyLog, ensureWorker, hasPurchased, readState,
  renewAndReapLeases, backoffSeconds, dropStaleEntries, LEASE_S,
} from './lib/rebuy.mjs';
import { runNewSessionLoop, isCardDeclined, declineReason, restartProfile } from './lib/session.mjs';

const IDLE_EXIT_MS = 60_000;
const TICK_MS = 1500;
const nowSec = () => Math.round(Date.now() / 1000);
/** Drop the queue entry for this email (finished / rescheduled). */
/** Drop the queue entry for this email — matched by fireAt so a NEW entry the flow queued while the run was finishing
 *  is NOT deleted (it was deleting the freshly queued next rebuy → chain stopped after one success). */
function dropEntry(email, fireAt) {
  const same = (e) => e && e.email === email && (fireAt == null || Math.abs(Number(e.fireAt) - Number(fireAt)) < 2);
  writeQueue(readQueue().filter((e) => !same(e)));
}

process.env.CC_REBUY_WORKER = '1';

try {
  const prev = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
  if (prev && prev !== process.pid) {
    try { process.kill(prev, 0); rebuyLog(`worker already running (pid ${prev}) — new instance exits`); process.exit(0); } catch {}
  }
} catch {}
fs.writeFileSync(PID_PATH, String(process.pid));

const children = new Map(); // email -> { proc, card, entry }
let newSessionBusy = false;
let idleSince = 0;
let ticking = false;

// ---------------- new session loop (new account, next card) ----------------
async function startNewSession(reason) {
  if (newSessionBusy) { rebuyLog('new-session loop already running — skip'); return; }
  newSessionBusy = true;
  try {
    const r = await runNewSessionLoop({ log: (m) => rebuyLog(m), reason });
    rebuyLog('new-session loop finished: ' + JSON.stringify(r));
  } catch (e) {
    rebuyLog('new-session loop error: ' + String(e.message || e).slice(0, 140));
  } finally {
    newSessionBusy = false;
    idleSince = 0;
  }
}

// ---------------- one rebuy run (same account, same card) ----------------
function spawnRebuy(entry, card) {
  const useCardBilling = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'ui-state.json'), 'utf8')).useCardBilling !== false; } catch { return true; } })();
  const env = {
    ...process.env,
    CC_REBUY: '1',
    CC_NEW_NUMBER: '1',
    CC_MANUAL_ADDRESS: '0',
    CC_CARD_BILLING: useCardBilling ? '1' : '0',
    CC_CARDS: JSON.stringify([{ ...card, name: card.name || '' }]),
  };
  rebuyLog(`${entry.email} → starting $99.99 rebuy with card •••• ${String(card.number).slice(-4)} (${card.exp})`);
  const proc = spawn(process.execPath, [path.join(ROOT, 'resume.mjs'), '--email', entry.email], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  const onData = (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) rebuyLog(`  [${entry.email}] ${line}`);
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  children.set(entry.email, { proc, card, entry });
  proc.on('exit', (code) => {
    children.delete(entry.email);
    rebuyLog(`${entry.email} → rebuy run exited code=${code}`);
    if (code === 0) {
      dropEntry(entry.email, entry.fireAt);   // only THIS entry — the flow already queued the next rebuy for the same email
      const why = declineReason(entry.email);
      if (why === 'pending-auth') {
        rebuyLog(`${entry.email} → intent still PENDING-AUTH — no new charge made; re-check queued by the flow`);
      } else {
        rebuyLog(`${entry.email} → rebuy SUCCESS with •••• ${String(card.number).slice(-4)} — next rebuy queued by the flow`);
      }
      return;
    }
    const declined = isCardDeclined(entry.email);
    if (declined) {
      // CARD DECLINED → the account's job is DONE: mark `done`, no more automation control (window stays open
      // with whatever SC it topped up); automation continues with a NEW session (new account) + NEXT card
      const st = markDone(entry.email, 'card declined');
      const topup = Number(st?.flags?.topupSC ?? 0).toFixed(2);
      rebuyLog(`[done] ${entry.email} → card •••• ${String(card.number).slice(-4)} DECLINED (${declineReason(entry.email)}) — session DONE (stays OPEN) — topped up ${topup} SC`);
      startNewSession('rebuy declined');
      return;
    }
    // TECHNICAL failure (payment page not loaded / proxy / timeout — card NOT declined) → restart the profile on
    // another proxy and retry with exponential backoff + jitter (attempt counter lives in the queue entry)
    const attempts = Number(entry.attempts || 0) + 1;
    const delay = backoffSeconds(attempts, rebuyConfig().retrySeconds);
    rebuyLog(`${entry.email} → rebuy technical failure (code ${code}, ${declineReason(entry.email) || 'no reason'}) — restarting profile on another proxy, retry in ${delay}s (attempt ${attempts})`);
    restartProfile(entry.email, { switchProxy: true, log: (m) => rebuyLog('  ' + m) });
    dropEntry(entry.email, entry.fireAt);
    const q = readQueue();
    q.push({ email: entry.email, fireAt: nowSec() + delay, idx: q.length, attempts });   // unclaimed → a fresh worker can pick it up
    writeQueue(q);
    ensureWorker();
  });
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    let q = readQueue();
    // accounts marked done (card declined) are out of automation permanently — drop any stray queue entry
    const doneEmails = new Set(q.filter((e) => e && e.email && readState(e.email)?.flags?.done).map((e) => e.email));
    if (doneEmails.size) { q = q.filter((e) => !doneEmails.has(e.email)); writeQueue(q); }
    // leases: renew while the run is alive, reclaim when the worker died mid-run (crash ⇒ no stranding)
    let dirty = renewAndReapLeases(q, { alive: new Set(children.keys()), now, leaseSec: LEASE_S, log: rebuyLog });
    // stale entries (queued while nothing was running) must not hijack a fresh START with an old account
    if (dropStaleEntries(q, { now, staleSec: rebuyConfig().staleAfterSeconds, log: rebuyLog })) dirty = true;
    if (dirty) writeQueue(q);
    const due = newSessionBusy
      ? []
      : q.filter((e) => e && e.email && !doneEmails.has(e.email) && !e.claimedBy && (Number(e.fireAt) || 0) * 1000 <= now && !children.has(e.email));
    for (const e of due) {
      // ATOMIC claim (SQLite UPDATE … WHERE claimed_by IS NULL) — two workers/producers can never fire the same entry
      const leaseUntil = nowSec() + LEASE_S;
      const won = claimQueueEntry(e.email, e.fireAt, process.pid, leaseUntil);
      let t = { ...e, claimedBy: process.pid, leaseUntil };
      if (won === false) continue;                          // someone else took it
      if (won === null) {
        // JSON fallback (sqlite unavailable)
        const cur = readQueue();
        const x = cur.find((z) => z && z.email === e.email && z.fireAt === e.fireAt);
        if (!x || x.claimedBy) continue;
        x.claimedBy = process.pid;
        x.leaseUntil = leaseUntil;
        writeQueue(cur);
      }
      // 1 card per account → the rebuy reuses the account's own card (state.card); fall back to the rotation only if unknown
      const card = accountCard(t.email) || nextRotationCard()?.card;
      if (!card) {
        rebuyLog(`${t.email} → rebuy skipped — no card bound to the account and no cards in the list`);
        dropEntry(t.email, t.fireAt);
        continue;
      }
      t = { ...t, card };
      spawnRebuy(t, card);
    }
    if (readQueue().length || children.size || newSessionBusy) idleSince = 0;
    else {
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince > IDLE_EXIT_MS) {
        rebuyLog('queue empty — worker idle exit');
        try { if (Number(fs.readFileSync(PID_PATH, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_PATH); } catch {}
        process.exit(0);
      }
    }
  } catch (e) {
    rebuyLog('tick error: ' + String(e.message || e));
  } finally {
    ticking = false;
  }
}

rebuyLog(`worker started (pid ${process.pid}) — queue ${readQueue().length} entr${readQueue().length === 1 ? 'y' : 'ies'}`);
setInterval(tick, TICK_MS);
tick();
