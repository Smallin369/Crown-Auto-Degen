// Backend session policy — what happens after every card purchase attempt.
//
// Rules (confirmed with the owner):
//   • ALWAYS 1 card per account. The card that completes the first $99.99 purchase is bound to the account
//     (state/<email>.json `card`); every later rebuy reuses THAT same card (the site has it saved).
//     The card is consumed from the cards list once it pays; the next account gets the NEXT card.
//   • First purchase SUCCESS → window stays open; backend queues the next rebuy 5 min later (same card).
//   • Rebuy SUCCESS → another rebuy is queued 5 min later. Repeat.
//   • CARD DECLINED after a purchase → the account is DONE: `done` flag set, no more automation control over
//     the session (window left open with the SC it topped up), automation continues with a NEW session
//     (new account) using the NEXT card in the list.
//   • CARD DECLINED and the account never purchased → close + delete that Vision profile immediately,
//     start a new session loop with the next card.
//   • TECHNICAL failure (payment page not loaded / proxy / timeout — card NOT declined) → retry until it can
//     purchase: restart the profile, switch to another proxy, resume the same session with the same card.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { ROOT, cardsList, nextRotationCard, nextUnclaimedCard, claimCard, releaseCard, consumeCard, keepCard, readState, markDone } from './rebuy.mjs';
import { loadSettings, nextRotatingProxy } from './vision.mjs';
import * as zf from './zerofraud.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function readUiState() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'ui-state.json'), 'utf8')) || {}; } catch { return {}; }
}

function useCardBilling() {
  const ui = readUiState();
  return ui.useCardBilling !== false;   // same toggle as the GUI checkbox, default on
}

/** Account details for a new signup — same fields the GUI's detailsJSON() sends (from ui-state.json). */
export function detailsFromUiState(email) {
  const ui = readUiState();
  return {
    firstName: ui.firstName || 'Brooke',
    lastName: ui.lastName || 'Garcia',
    title: String(ui.title || 'Ms').replace('.', ''),
    dobMonth: ui.dobMonth || '04',
    dobDay: ui.dobDay || '03',
    dobYear: ui.dobYear || '2007',
    password: ui.password || 'Huat@8888!',
    street: ui.street || '123 Main St',
    city: ui.city || 'Austin',
    state: ui.state || 'TX',
    zip: ui.zip || '78701',
    country: ui.country || 'US',
    email,
    phone: '',
  };
}

function recordEmail(email, password) {
  try {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    fs.appendFileSync(path.join(ROOT, 'emails.txt'), `${ts} | ${email} | ${password} | backend\n`);
  } catch {}
}

/** Stop + delete the Vision profile of an account (close-profile.mjs). */
export function closeAndDeleteProfile(email) {
  try {
    return execFileSync(process.execPath, [path.join(ROOT, 'tools', 'close-profile.mjs'), email], { cwd: ROOT, encoding: 'utf8', timeout: 90000 }).trim().split('\n').pop();
  } catch (e) {
    return 'CLOSED ERR ' + String(e.message || e).slice(0, 100);
  }
}

/** Restart the Vision profile (fresh browser); --switch-proxy re-points it at another healthy proxy. */
export function restartProfile(email, { switchProxy = true, log = () => {} } = {}) {
  try {
    const args = [path.join(ROOT, 'tools', 'restart-profile.mjs'), email];
    if (switchProxy) args.push('--switch-proxy');
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    for (const l of out.split('\n').filter(Boolean)) log(l);
    return out;
  } catch (e) {
    log('restart-profile failed: ' + String(e.message || e).slice(0, 100));
    return '';
  }
}

/** Reasons that mean the CARD itself was declined (no top-up possible) vs a technical hiccup on a good card. */
const DECLINED_REASONS = ['retryable-failure', 'oops', 'declined'];
export function declineReason(email) {
  const st = readState(email);
  const att = st && st.goalInfo && st.goalInfo.cardPurchase && st.goalInfo.cardPurchase.attempts;
  const r = Array.isArray(att) && att.length ? att[att.length - 1].reason : '';
  return String(r || '');
}
export function isCardDeclined(email) {
  const r = declineReason(email).toLowerCase();
  if (['no card form', 'no button', 'modal-closed', 'timeout', 'no form'].some((t) => r.includes(t))) return false;   // technical (nothing was submitted to the issuer)
  return DECLINED_REASONS.some((d) => r.includes(d));
}

function linkHookFor(email, settings, log) {
  let asked = false;
  return (p) => {
    if (asked) return;
    asked = true;
    zf.waitForConfirmationLink(settings, email, { timeoutMs: 150000 })
      .then((link) => { log(`zerofraud link delivered for ${email}`); try { p.stdin.write(link + '\n'); } catch {} })
      .catch((e) => log('zerofraud link failed: ' + String(e.message || e).slice(0, 110)));
  };
}

// we need the link hook tied to the child: wrap runNode usage by injecting the email-specific handler
function spawnWith(ctx, script, args, env, log, onNeedLink) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, script), ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const flush = (final = false) => {
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const t = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!t) continue;
        log(`  [${ctx.tag || ''}] ${t}`);
        if (onNeedLink && t.includes('@@NEED_LINK@@')) onNeedLink(p);
      }
      if (final && buf.trim()) { log(`  [${ctx.tag || ''}] ${buf.trim()}`); buf = ''; }
    };
    p.stdout.on('data', (d) => { buf += String(d); flush(); });
    p.stderr.on('data', (d) => { buf += String(d); flush(); });
    p.on('exit', (code) => { flush(true); resolve(Number(code ?? 1)); });
  });
}

/** signup.mjs for a new account (zerofraud email + next card + next proxy). */
function spawnSignup({ email, card, proxyName, log, settings }) {
  const details = detailsFromUiState(email);
  const args = [path.join(ROOT, 'signup.mjs'), '--details', JSON.stringify(details), '--slot', '-1', '--slots', '1', '--tile', '0', '--keep-open', '1'];
  if (proxyName) args.push('--proxy', proxyName);
  const env = {
    CC_NEW_NUMBER: '1',
    CC_MANUAL_ADDRESS: '0',
    CC_CARD_BILLING: useCardBilling() ? '1' : '0',
    CC_CARDS: JSON.stringify([card]),
  };
  delete env.CC_REBUY;
  return spawnWith({ tag: email }, 'signup.mjs', args, env, log, linkHookFor(email, settings, log));
}

/** resume.mjs for an existing account (same card, optional rebuy cycle). */
function spawnResume({ email, card, rebuy = false, log }) {
  const args = [path.join(ROOT, 'resume.mjs'), '--email', email];
  const env = {
    CC_NEW_NUMBER: '1',
    CC_MANUAL_ADDRESS: '0',
    CC_CARD_BILLING: useCardBilling() ? '1' : '0',
  };
  if (card) env.CC_CARDS = JSON.stringify([card]);
  if (rebuy) env.CC_REBUY = '1'; else delete env.CC_REBUY;
  return spawnWith({ tag: email }, 'resume.mjs', args, env, log, null);
}

function hasState(email) {
  try { return fs.existsSync(path.join(ROOT, 'state', String(email).replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json')); } catch { return false; }
}

/** Classify an ended run: 'ok' | 'declined' | 'technical'. */
function classify(email, code) {
  if (code === 0) return 'ok';
  if (isCardDeclined(email)) return 'declined';
  return 'technical';
}

/**
 * Retry a resume run until it purchases or the card declines:
 * technical failure → restart the profile on ANOTHER proxy, resume again, forever.
 */
async function retryResumeUntilOutcome(email, { card, rebuy, log, maxTechnical = 25 }) {
  for (let k = 1; k <= maxTechnical; k++) {
    const code = await spawnResume({ email, card, rebuy, log });
    const kind = classify(email, code);
    if (kind === 'ok') return { kind, code, attempts: k };
    if (kind === 'declined') return { kind, code, attempts: k };
    log(`${email} technical failure (code ${code}, ${declineReason(email) || 'no reason'}) — restarting profile on another proxy and retrying (${k}/${maxTechnical})`);
    restartProfile(email, { switchProxy: true, log });
    await sleep(1500);
  }
  return { kind: 'technical', code: 5, attempts: maxTechnical };
}

/**
 * New session loop: until an account purchases (or the cards run out):
 *   signup → goal → $99.99 purchase, each attempt = new email + NEXT card + next proxy.
 *   declined card  → card consumed, profile closed + deleted, next attempt.
 *   technical fail → same card kept, profile closed + deleted, next attempt (signup again).
 */
export async function runNewSessionLoop({ log = () => {}, settings, maxAttempts = 30, reason = '' } = {}) {
  const s = settings || loadSettings();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const card0 = nextUnclaimedCard();
    const pick = card0 ? { card: card0 } : nextRotationCard();
    if (!pick) { log('no cards left in the list — new session loop stops'); return { ok: false, reason: 'no cards' }; }
    const proxy = nextRotatingProxy(s);
    let email = '';
    try { email = (await zf.quickMailbox(s)).address || ''; } catch (e) { log('zerofraud quick mailbox failed: ' + String(e.message || e).slice(0, 120)); }
    if (!email) { log('could not allocate an email — new session loop stops'); return { ok: false, reason: 'no email' }; }
    recordEmail(email, detailsFromUiState(email).password);
    try { claimCard(pick.card.number, email); } catch {}
    log(`new session (${reason || 'loop'} ${attempt}/${maxAttempts}) → ${email} | card •••• ${pick.card.number.slice(-4)} (${pick.card.exp}) | proxy ${proxy?.name || '?'}`);
    let code = 1;
    try { code = await spawnSignup({ email, card: pick.card, proxyName: proxy?.name, log, settings: s }); }
    catch (e) { log('signup spawn failed: ' + String(e.message || e).slice(0, 120)); }
    const kind = classify(email, code);
    if (kind === 'ok') { log(`new session ${email} → PURCHASED ✓ (card •••• ${pick.card.number.slice(-4)})`); return { ok: true, email, card: pick.card }; }
    if (kind === 'declined') {
      log(`new session ${email} → card •••• ${pick.card.number.slice(-4)} DECLINED (${declineReason(email)}) → closing + deleting the profile, next card`);
      log(closeAndDeleteProfile(email));
      if (readState(email)?.doneReason !== 'ended from HUD button') consumeCard(pick.card.number);   // manual END keeps the card
      else log(`new session ${email} → ended by ✕ END button — card •••• ${pick.card.number.slice(-4)} KEPT in the list`);
      await sleep(800);
      continue;
    }
    // technical failure — card is fine. If the signup got far enough to have state, keep the session going on another proxy.
    if (hasState(email) && /signed_up|goal|paused/.test(String(readState(email)?.stage || ''))) {
      log(`new session ${email} → technical failure (code ${code}, ${declineReason(email) || 'no reason'}) — restarting profile on another proxy and resuming the same session`);
      restartProfile(email, { switchProxy: true, log });
      const r = await retryResumeUntilOutcome(email, { card: pick.card, rebuy: false, log });
      if (r.kind === 'ok') { log(`new session ${email} → PURCHASED ✓ (card ••${pick.card.number.slice(-4)})`); return { ok: true, email, card: pick.card }; }
      if (r.kind === 'declined') { log(`new session ${email} → card DECLINED (${declineReason(email)}) → closing + deleting, next card`); log(closeAndDeleteProfile(email)); if (readState(email)?.doneReason !== 'ended from HUD button') consumeCard(pick.card.number); await sleep(800); continue; }
    }
    log(`new session ${email} → did not finish (code ${code}) — closing + deleting the profile, retrying with the same card`);
    log(closeAndDeleteProfile(email));
    keepCard(pick.card.number);
    await sleep(800);
  }
  log(`new session loop stopped after ${maxAttempts} attempts`);
  return { ok: false, reason: 'max attempts' };
}

/** Does the card list still have any cards for the next new session? */
export function cardsLeft() { return cardsList().length; }

export { markDone };
