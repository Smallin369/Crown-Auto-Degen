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
import { chromium } from 'playwright';
import { loadSettings } from '../lib/vision.mjs';
import { hudBoot } from '../lib/flow.mjs';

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

const attached = new Map(); // port -> { browser, profiles:Set<profileId> }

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

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const profs = await listPorts();
    if (profs === null) return;
    const ports = new Set(profs.map((p) => p.port));
    for (const port of ports) {
      if (!attached.has(port)) await attachPort(port);
      else {
        // connection still alive? re-hook if a page navigated while we were disconnected
        const e = attached.get(port);
        try {
          if (e.browser && e.browser.isConnected()) {
            for (const ctx of e.browser.contexts()) for (const pg of ctx.pages()) await hookPage(pg, port);
          } else detach(port);
        } catch {}
      }
    }
    // detach ports that are no longer running
    for (const port of [...attached.keys()]) if (!ports.has(port)) detach(port);
  } catch {}
  busy = false;
}

log(`started (pid ${process.pid})`);
setInterval(tick, POLL_MS);
tick();
