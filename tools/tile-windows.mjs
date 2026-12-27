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
      const r = await positionWindow(page, slot, profs.length);
      console.log(`  slot ${slot}/${profs.length} port ${p.port} → ${JSON.stringify(r.requested || r)}${r.error ? ' (fallback: ' + r.error + ')' : ''}`);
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

let lastSig = '';
let lastAt = 0;
console.log('tile-windows --watch: re-tiling whenever the running profile set changes…');
setInterval(async () => {
  const profs = await running();
  const sig = profs.map((p) => `${p.profile_id}:${p.port}`).join(',');
  const changed = sig !== lastSig;
  if (changed || Date.now() - lastAt > 60000) {
    lastSig = sig;
    lastAt = Date.now();
    if (profs.length) await tileAll();
  }
}, 4000);
