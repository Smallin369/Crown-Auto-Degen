#!/usr/bin/env node
// HUD keeper: keeps the in-page status pill (#__ccHud) present in EVERY running Vision profile browser —
// including after page reloads and when NO flow process is attached.
//
// Why: the banner is installed with Playwright `page.addInitScript(hudBoot)`, and that CDP init script dies with the
// connection (resume.mjs/signup.mjs exit → next reload = no banner). This small daemon stays attached to each running
// profile's CDP port, re-registers the init script and repaints the pill from localStorage[cc-hud-v2].
//
// Started automatically by lib/rebuy.mjs#ensureWorker() (and safe to run manually). One instance (pid file).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { loadSettings } from '../lib/vision.mjs';
import { hudBoot } from '../lib/flow.mjs';
import { markDone, readState } from '../lib/rebuy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PID_PATH = path.join(ROOT, 'hud-keeper.pid');
const LOG_PATH = path.join(ROOT, 'logs', 'hud-keeper.log');
const POLL_MS = 2000;

try {
  const prev = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
  if (prev && prev !== process.pid) {
    try {
      process.kill(prev, 0);
      process.exit(0); // already running
    } catch {}
  }
} catch {}
fs.writeFileSync(PID_PATH, String(process.pid));

const log = (m) => {
  const line = `${new Date().toISOString().slice(11, 19)} [hud-keeper] ${m}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    fs.appendFileSync(LOG_PATH, line + '\n');
  } catch {}
};

const settings = loadSettings();
const localBase = settings.vision.localBase;
const token = settings.vision.token;

async function listPorts() {
  try {
    const r = await fetch(`${localBase}/list`, { headers: { 'X-Token': token }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.profiles || []).map((p) => ({ port: p.port, profileId: p.profile_id })).filter((p) => p.port);
  } catch {
    return null;
  }
}

const attached = new Map(); // port -> { browser, profileId }
const portProfile = new Map(); // port -> profileId (from /list)

let folderIdCache = '';
async function visionFolderId() {
  if (folderIdCache) return folderIdCache;
  try {
    const r = await fetch(`${settings.vision.apiBase}/folders`, { headers: { 'x-token': token } });
    const j = await r.json().catch(() => null);
    folderIdCache = ((j && j.data) || []).find((f) => f.folder_name === settings.vision.folderName)?.id || '';
  } catch {}
  return folderIdCache;
}
async function emailForProfileId(profileId) {
  if (!profileId) return '';
  try {
    const fid = await visionFolderId();
    if (!fid) return '';
    const r = await fetch(`${settings.vision.apiBase}/folders/${fid}/profiles`, { headers: { 'x-token': token } });
    const j = await r.json().catch(() => null);
    return (((j && j.data && j.data.items) || []).find((p) => p.id === profileId)?.profile_name) || '';
  } catch {
    return '';
  }
}

async function attachPort(port) {
  if (attached.has(port)) return;
  const entry = { browser: null };
  attached.set(port, entry);
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    entry.browser = browser;
    browser.on('disconnected', () => {
      try { attached.delete(port); } catch {}
    });
    for (const ctx of browser.contexts()) {
      for (const page of ctx.pages()) hookPage(page, port);
      ctx.on('page', (pg) => hookPage(pg, port));
    }
    log(`attached to profile port ${port}`);
  } catch (e) {
    attached.delete(port);
  }
}

async function hookPage(page, port) {
  if (page.__hudHook) return;
  page.__hudHook = true;
  const paint = async () => {
    try { await page.evaluate(hudBoot, null); } catch {}
  };
  try { await page.addInitScript(hudBoot); } catch {}
  page.on('domcontentloaded', paint);
  page.on('load', paint);
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) paint(); });
  await paint();
}

function detach(port) {
  const e = attached.get(port);
  if (!e) return;
  attached.delete(port);
  try { e.browser && e.browser.close().catch(() => {}); } catch {}
}


/** The ✕ END button in the HUD wrote localStorage['cc-hud-kill'] → stop the flow, mark the account done, close + delete
 *  the Vision profile (the whole session disappears). */
function killSession(email) {
  if (!email) return;
  log(`HUD ✕ → ending + deleting session ${email}`);
  try {
    if (process.platform === 'win32') {
      execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${email}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 8000, stdio: 'ignore' });
    } else {
      execFileSync('pkill', ['-f', email], { timeout: 4000, stdio: 'ignore' });
    }
  } catch {}
  try { markDone(email, 'ended from HUD button'); } catch {}
  // make any worker loop classify it as declined (so it stops retrying this account, no 25x loop)
  try {
    const f = path.join(ROOT, 'state', String(email).replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json');
    if (fs.existsSync(f)) {
      const st = JSON.parse(fs.readFileSync(f, 'utf8'));
      st.goalInfo = { ...(st.goalInfo || {}), cardPurchase: { ok: false, attempts: [{ card: 'hud-end', ok: false, reason: 'declined' }] }, cardDeclined: true };
      st.stage = 'done';
      fs.writeFileSync(f, JSON.stringify(st, null, 2));
    }
  } catch {}
  try { execFileSync(process.execPath, [path.join(ROOT, 'tools', 'close-profile.mjs'), email], { timeout: 60000, stdio: 'ignore' }); } catch {}
  log(`session ended + deleted: ${email}`);
}

/** look for a pending ✕ END click (localStorage cc-hud-kill) on every attached page */
async function pollKillRequests() {
  for (const [port, entry] of attached) {
    if (!entry.browser || !entry.browser.isConnected()) continue;
    for (const ctx of entry.browser.contexts()) {
      for (const pg of ctx.pages()) {
        const req = await pg
          .evaluate(() => {
            try {
              const raw = localStorage.getItem('cc-hud-kill');
              if (!raw) return null;
              localStorage.removeItem('cc-hud-kill');
              return JSON.parse(raw);
            } catch (e) { return null; }
          })
          .catch(() => null);
        if (req) {
          let email = req.email || '';
          if (!email) email = await emailForProfileId(portProfile.get(port));
          if (email) {
            try { killSession(email); } catch (e) { log('kill error: ' + String(e.message || e).slice(0, 120)); }
          } else log('kill request without an email (no cc-hud-email, no profile match)');
        }
      }
    }
  }
}

let busy = false;
let busySince = 0;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('keeper timeout')), ms))]);
async function tick() {
  if (busy) {
    if (Date.now() - busySince < 45000) return;   // watchdog: a hung CDP call must not freeze the keeper forever
    log('watchdog: tick stuck >45s — resetting');
    for (const port of [...attached.keys()]) detach(port);
  }
  busy = true;
  busySince = Date.now();
  try {
    await withTimeout(pollKillRequests(), 25000).catch(() => {});
    const profs = await listPorts();
    if (profs === null) return;
    for (const p of profs) portProfile.set(p.port, p.profileId);
    const ports = new Set(profs.map((p) => p.port));
    for (const port of ports) {
      if (!attached.has(port)) await withTimeout(attachPort(port), 15000).catch(() => {});
      else {
        // connection still alive? re-hook if a page navigated while we were disconnected
        const e = attached.get(port);
        try {
          if (e.browser && e.browser.isConnected()) {
            await withTimeout((async () => {
              for (const ctx of e.browser.contexts()) for (const pg of ctx.pages()) await hookPage(pg, port);
            })(), 10000).catch(() => {});
          } else detach(port);
        } catch {}
      }
    }
    // detach ports that are no longer running
    for (const port of [...attached.keys()]) if (!ports.has(port)) detach(port);
  } catch {}
  finally { busy = false; }
}

log(`started (pid ${process.pid})`);
setInterval(tick, POLL_MS);
tick();
