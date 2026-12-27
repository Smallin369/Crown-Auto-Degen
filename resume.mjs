// Resume the CrownCoins flow for an account at ANY point (after a pause, stop, crash or closed window).
// It re-opens the same Vision profile (same fingerprint/cookies), detects what's on screen and continues
// until the $99.99 goal page is reached.
//
// Usage:
//   node resume.mjs                      # most recently updated account state
//   node resume.mjs --email a@b.com      # specific account
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { loadSettings, ROOT, ensureProfileForAccount, startProfileWithFailover } from './lib/vision.mjs';
import { loadProfile } from './lib/ls.mjs';
import { runToGoal } from './lib/flow.mjs';
import { positionWindow } from './lib/ls.mjs';
import { loadRunState, saveRunState, latestRunState, listRunStates, appendSessionSummary } from './lib/runstate.mjs';
import { ensureWorker } from './lib/rebuy.mjs';
import { emitEvent } from './lib/events.mjs';

const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const settings = loadSettings();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let state = getArg('--email', null) ? loadRunState(getArg('--email')) : latestRunState();
if (!state) {
  const all = listRunStates();
  console.log(all.length ? 'no matching state; known accounts:\n' + all.map((s) => `  ${s.email}  (goal=${s.goal || false}, updated ${s.updatedAt})`).join('\n') : 'no run state found — run signup.mjs first');
  process.exit(1);
}
const email = state.email;
const profile = state.profileDetails || loadProfile();
const logFile = path.join(ROOT, 'flow-resume.log');
const tStart = Date.now();
const runId = tStart.toString(36);
const ev = (event, f = {}) => emitEvent({ run: runId, email, source: 'resume', event, ...f });
ev('run_start', { stage: state.stage || null, proxy: state.proxy || null });
const log = (m) => { const line = `${new Date().toISOString().slice(11, 19)} ${m}`; console.log(m); try { fs.appendFileSync(logFile, line + '\n'); } catch {} };

log(`resuming ${email} | saved stage=${state.stage || '?'} tutorialDone=${state.flags?.tutorialDone} phone=${state.flags?.phoneVerified} billing=${state.flags?.billingSubmitted}`);

// safety net (belt + braces with the launchd agent): any producer revives the rebuy worker if it is down
try { ensureWorker(); } catch {}

// --- find the Vision profile (by id, else by name == email) and make sure it is running ---
const localBase = settings.vision.localBase, token = settings.vision.token;
const api = async (method, p) => {
  const r = await fetch(settings.vision.apiBase + p, { method, headers: { 'x-token': token, 'content-type': 'application/json' } });
  return r.json();
};
if (!state.folderId) {
  const f = (await api('GET', '/folders')).data.find((x) => x.folder_name === settings.vision.folderName);
  if (!f) { console.error('Vision folder not found'); process.exit(1); }
  state.folderId = f.id;
}
let profileId = state.profileId;
if (!profileId) {
  const items = ((await api('GET', `/folders/${state.folderId}/profiles`)).data || {}).items || [];
  profileId = items.find((p) => p.profile_name === email)?.id;
  if (!profileId) { console.error('Vision profile not found for ' + email); process.exit(1); }
  state.profileId = profileId;
}

// local Vision API must be up (auto-launch the Vision app if it is not)
async function localList() {
  try {
    const r = await fetch(localBase + '/list', { headers: { 'X-Token': token }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    return (await r.json()).profiles || [];
  } catch { return null; }
}
let running = await localList();
if (running === null) {
  log('Vision local API is down -> launching the Vision app ...');
  try { spawn('open', ['-a', 'Vision'], { stdio: 'ignore', detached: true }).unref(); } catch {}
  for (let i = 0; i < 40 && running === null; i++) { await sleep(500); running = await localList(); }
  if (running === null) { console.error(`Vision local API not reachable at ${localBase} — open the Vision app and retry`); process.exit(1); }
}

// make sure the profile still exists in the Vision folder; recreate it from the saved details if it was deleted
{
  const items = (((await api('GET', `/folders/${state.folderId}/profiles`)).data || {}).items) || [];
  let found = items.find((p) => p.id === profileId) || items.find((p) => p.profile_name === email);
  if (!found) {
    log(`Vision profile for ${email} is missing from the folder -> recreating it (proxy ${state.proxy || 'active'}) ...`);
    const stuff = await ensureProfileForAccount(settings, email, { proxyName: state.proxy });
    found = stuff.profile;
  }
  profileId = found.id;
  state.profileId = profileId;
}

let run = running.find((p) => p.profile_id === profileId);
// every window lives in its OWN quarter of the 2x2 grid: slot = how many OTHER profiles are already running
const GRID_SLOTS = Number(process.env.CC_GRID_SLOTS || 4);
const gridSlot = () => Math.min(GRID_SLOTS - 1, (running || []).filter((p) => p.profile_id !== profileId).length);
if (!run) {
  log(`Vision profile ${profileId.slice(0, 8)} is not running -> starting it ...`);
  try {
    const wArgs = (await import('./lib/ls.mjs')).windowArgs(gridSlot(), GRID_SLOTS);
    const started = await startProfileWithFailover(settings, email, { proxyName: state.proxy, log: (m) => log('  [proxy] ' + m), args: wArgs });
    profileId = started.profile.id;
    state.profileId = profileId;
    state.proxy = started.proxy.name;
    run = { port: started.port, pid: started.pid };
  } catch (e) {
    console.error('start failed:', e.message);
    process.exit(1);
  }
}
const port = run.port;
// wait for CDP
let cdpUp = false;
for (let i = 0; i < 60 && !cdpUp; i++) {
  try { const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) }); cdpUp = r.ok; } catch {}
  if (!cdpUp) await sleep(400);
}
if (!cdpUp) { console.error('CDP port not up: ' + port); process.exit(1); }

let browser = null;
for (let i = 0; i < 4 && !browser; i++) {
  try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); }
  catch (e) { if (i === 3) throw e; await sleep(800); }
}
const ctx0 = browser.contexts()[0];
// Playwright trace kept only on FAILURE (captures/trace-<email>-<ts>.zip) — evidence bundle for post-mortems
const traceOn = process.env.CC_TRACE !== '0';
if (traceOn) await ctx0.tracing.start({ screenshots: true, snapshots: true }).catch(() => {});
let page = ctx0.pages().find((p) => /crowncoinscasino\.com/.test(p.url())) || ctx0.pages().find((p) => !/^chrome:\/\//.test(p.url()));
if (!page) {
  page = await ctx0.newPage();
  await page.goto('https://crowncoinscasino.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
}

try { if (process.env.CC_TILE !== '0') await positionWindow(page, gridSlot(), GRID_SLOTS); } catch {}
const fctx = {
  profile,
  settings,
  log,
  tutorialDone: state.flags?.tutorialDone,
  tutorialChecked: state.flags?.tutorialChecked,
  phoneVerified: state.flags?.phoneVerified,
  billingSubmitted: state.flags?.billingSubmitted,
  pva: state.pva || undefined,
  cardsPaid: Boolean(state.flags?.cardsPaid),
  scBalance: state.flags?.scBalance ?? null,
  forceNewCard: Boolean(state.flags?.forceNewCard),
  topupSC: state.flags?.topupSC ?? null,
  done: Boolean(state.flags?.done),
  payment: state.payment || null,   // durable payment intent → reconciliation instead of blind resubmission
  event: ev,
    streamer: (() => { try { return process.env.CC_STREAMER === '1' || JSON.parse(fs.readFileSync(path.join(ROOT, 'ui-state.json'), 'utf8')).streamer === true; } catch { return process.env.CC_STREAMER === '1'; } })(),
  persist: (c) =>
    saveRunState(email, { folderId: state.folderId, profileId, proxy: state.proxy, ip: state.ip, profileDetails: profile, ctx: c }),
};

const goal = await runToGoal(page, fctx);
saveRunState(email, { goal: Boolean(goal && goal.ok), goalInfo: goal, stage: goal && goal.ok ? 'goal' : goal.paused ? 'paused' : 'failed' });
log('GOAL ' + JSON.stringify(goal));
{
  const purchaseOk = Boolean(goal && goal.cardPurchase && goal.cardPurchase.ok);
  const atts = (goal && goal.cardPurchase && goal.cardPurchase.attempts) || [];
  const lastAtt = atts[atts.length - 1];
  ev('run_end', {
    ok: Boolean(goal && goal.ok),
    outcome: goal && goal.ok ? (goal.cardPurchase ? (purchaseOk ? 'SUCCESS' : goal.cardStuck ? 'PAYMENT_STUCK' : goal.cardDeclined ? 'DECLINED' : 'GOAL') : 'GOAL') : goal && goal.proxyFailed ? 'PROXY_FAILED' : goal && goal.paused ? 'PAUSED' : goal && goal.stalled ? 'STALLED' : 'FAILED',
    purchaseOk,
    cardLast4: lastAtt && lastAtt.card ? String(lastAtt.card).replace(/\D/g, '').slice(-4) : null,
    reason: (lastAtt && !purchaseOk && lastAtt.reason) || null,
    ms: Date.now() - tStart,
  });
  if (traceOn) {
    if (purchaseOk) await ctx0.tracing.stop().catch(() => {});
    else {
      const tracePath = path.join(ROOT, 'captures', `trace-${String(email).replace(/[^a-zA-Z0-9@._+-]/g, '_')}-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`);
      try { fs.mkdirSync(path.join(ROOT, 'captures'), { recursive: true }); await ctx0.tracing.stop({ path: tracePath }); log('trace saved → ' + tracePath); }
      catch { await ctx0.tracing.stop().catch(() => {}); }
    }
  }
}
const outcome = goal.ok && goal.cardPurchase && goal.cardPurchase.ok ? 'SUCCESS' : goal.cardStuck ? 'PAYMENT_STUCK' : goal.cardDeclined ? 'DECLINED' : goal.ok ? 'GOAL' : goal.proxyFailed ? 'PROXY_FAILED' : goal.paused ? 'PAUSED' : goal.stalled ? 'STALLED_RESTART' : 'FAILED';
appendSessionSummary({ email, outcome, attempts: goal.cardPurchase && goal.cardPurchase.attempts, scBalance: goal.scBalance ?? fctx.scBalance, proxy: state.proxy, durationSec: (Date.now() - tStart) / 1000 });
process.exit(goal.ok ? (goal.cardStuck ? 5 : goal.cardDeclined ? 4 : 0) : goal.proxyFailed ? 5 : goal.stalled ? 5 : goal.paused ? 3 : 2);
