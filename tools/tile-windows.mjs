#!/usr/bin/env node
// Tile ALL running Vision browser windows into an equal grid that fills the screen
//   (2 running → side by side · 3 → 2×2 with last centred · 4 → perfect 2×2 · 5-6 → 3×2 …).
// Uses CDP Browser.setWindowBounds — works on macOS and Windows (RDP).
//
//   node tools/tile-windows.mjs            # tile now
//   node tools/tile-windows.mjs --watch    # keep them tiled (re-tiles whenever the set of running profiles changes)
import { chromium } from 'playwright';
import { loadSettings } from '../lib/vision.mjs';
import { positionWindow, desktopBounds } from '../lib/ls.mjs';

const args = process.argv.slice(2);
const watch = args.includes('--watch');
const TOTAL = Number((args.find((a) => a.startsWith('--slots=')) || '').split('=')[1] || 4);   // fixed grid: 4 quarters
const s = loadSettings();
const token = s.vision.token;
const localBase = s.vision.localBase;

async function running() {
  try {
    const r = await fetch(`${localBase}/list`, { headers: { 'X-Token': token }, signal: AbortSignal.timeout(2500) });
    const j = await r.json();
    return (j.profiles || []).filter((p) => p.port).sort((a, b) => String(a.profile_id).localeCompare(String(b.profile_id)));
  } catch {
    return [];
  }
}

async function tileAll() {
  const profs = await running();
  if (!profs.length) {
    console.log('no running Vision profiles');
    return false;
  }
  const scr = desktopBounds();
  let i = 0;
  for (const p of profs) {
    const slot = i++;
    let browser = null;
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${p.port}`);
      const ctx = browser.contexts()[0];
      const page = ctx.pages().find((pg) => !/^chrome:\/\//.test(pg.url())) || ctx.pages()[0];
      if (!page) continue;
      const r = await positionWindow(page, slot, TOTAL);
      console.log(`  slot ${slot}/${TOTAL} port ${p.port} → ${JSON.stringify(r.requested || r)}${r.error ? ' (fallback: ' + r.error + ')' : ''}`);
    } catch (e) {
      console.log(`  port ${p.port} error: ${String(e.message || e).slice(0, 90)}`);
    } finally {
      if (browser) await browser.close().catch(() => {});   // NOTE: close() on CDP disconnects only
    }
  }
  console.log(`tiled ${profs.length} window(s) into a ${Math.ceil(Math.sqrt(profs.length))}-panel grid on ${scr.w}x${scr.h}`);
  return true;
}

if (!watch) {
  await tileAll();
  process.exit(0);
}

// ---- watch mode: keep them LOCKED in place ---------------------------------------------------------------
// Persistent CDP connections per profile port (no reconnect churn) + a bounds check every 2.5 s: if a window is not
// where the grid says it should be (user dragged it, Chrome restored an old size, the worker restarted the profile,
// a session opened at default size) it is put back. That is the "locked into place" feel.
const attached = new Map(); // port -> { browser, pages: Set }
const EXPECT = new Map();   // port -> { left, top, width, height }

async function expectedFor(n) {
  const profs = await running();
  const scr = desktopBounds();
  // mirror of positionWindow()'s layout math (keep in sync!)
  let client = null, menuBar = 0;
  void client; void menuBar;
  const cols = (() => { let c = Math.max(n, 1); if (n >= 2 && scr.w / c < 500) c = 2; return c; })();
  const rows = Math.ceil(Math.max(n, 1) / cols);
  return { cols, rows, scr };
}

function boundsFor(idx, n, cols, rows, scr, menuBar) {
  const top0 = scr.y + menuBar;
  const usableH = Math.max(100, scr.h - menuBar);
  const w = Math.floor(scr.w / cols), h = Math.floor(usableH / rows);
  const col = idx % cols, row = Math.floor(idx / cols);
  const inRow = row === rows - 1 && n % cols ? n % cols : cols;
  const rowOffset = Math.floor((scr.w - inRow * w) / 2);
  const left = scr.x + rowOffset + (row === rows - 1 && n % cols ? idx % inRow : col) * w;
  const top = top0 + row * h;
  return { left, top, width: w, height: h };
}

async function attach(port) {
  if (attached.has(port)) return attached.get(port);
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const entry = { browser };
    browser.on('disconnected', () => attached.delete(port));
    attached.set(port, entry);
    return entry;
  } catch { return null; }
}

async function enforce() {
  const profs = await running();
  const ports = profs.map((p) => p.port);
  for (const p of [...attached.keys()]) if (!ports.includes(p)) { const e = attached.get(p); attached.delete(p); if (e?.browser) e.browser.close().catch(() => {}); }
  if (!profs.length) return;
  const { cols, rows, scr } = await expectedFor(TOTAL);
  let menuBar = 0;
  let i = 0;
  for (const p of profs) {
    const idx = i++;
    const e = await attach(p.port);
    if (!e || !e.browser || !e.browser.isConnected()) continue;
    try {
      const ctx = e.browser.contexts()[0];
      const page = ctx.pages().find((pg) => !/^chrome:\/\//.test(pg.url())) || ctx.pages()[0];
      if (!page) continue;
      const client = await ctx.newCDPSession(page);
      try {
        if (!menuBar && process.platform === 'darwin') {
          const cur0 = (await client.send('Browser.getWindowBounds', { windowId: (await client.send('Browser.getWindowForTarget')).windowId })).bounds;
          const mb = cur0 && typeof cur0.top === 'number' ? cur0.top - scr.y : 25;
          menuBar = mb > 0 && mb <= 40 ? mb : 25;
        }
        const { windowId } = await client.send('Browser.getWindowForTarget');
        const want = boundsFor(idx, TOTAL, cols, rows, scr, menuBar);
        const cur = (await client.send('Browser.getWindowBounds', { windowId })).bounds;
        const off = !cur || Math.abs((cur.left ?? -999) - want.left) > 4 || Math.abs((cur.top ?? -999) - want.top) > 4 ||
          Math.abs((cur.width ?? -999) - want.width) > 4 || Math.abs((cur.height ?? -999) - want.height) > 4 || cur.windowState !== 'normal';
        if (off) {
          await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
          await client.send('Browser.setWindowBounds', { windowId, bounds: want });
          console.log(`${new Date().toISOString().slice(11, 19)} re-tiled slot ${idx}/${TOTAL} port ${p.port} → ${JSON.stringify(want)}`);
        }
      } finally { await client.detach().catch(() => {}); }
    } catch {}
  }
}

console.log('tile-windows --watch: windows are re-locked into the grid every 2.5s…');
setInterval(enforce, 2500);
enforce();
