// Shared helpers: connect to Linken Sphere's Chromium over CDP, pick the right page, prompt CLI input.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const PROFILE_PATH = path.join(ROOT, 'profile.json');
export const ACCOUNTS_PATH = path.join(ROOT, 'accounts.json');

export function cdpURL(portOverride) {
  const port = String(portOverride || process.env.CDP_PORT || '9223');
  const host = process.env.CDP_HOST || '127.0.0.1';
  return `http://${host}:${port}`;
}

export async function cdpAlive(port) {
  try {
    const r = await fetch(`${cdpURL(port)}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Connect to the running browser over CDP and return the crowncoins page. */
export async function attach({ openIfMissing = true, port, waitMs = 10000 } = {}) {
  const url = cdpURL(port);
  // CDP can flake right after Vision starts a profile (port up → brief restart) → wait instead of failing on the first check
  let alive = await cdpAlive(port);
  for (const t0 = Date.now(); !alive && Date.now() - t0 < waitMs; ) {
    await new Promise((r) => setTimeout(r, 500));
    alive = await cdpAlive(port);
  }
  if (!alive) {
    throw new Error(
      `No Chrome DevTools endpoint at ${url} after ${Math.round(waitMs / 1000)}s.\n` +
      `The Vision profile did not expose its debug port (browser still starting, or the proxy blocked the launch).\n` +
      `Retry START — the next attempt starts a fresh profile on another proxy.`
    );
  }
  const browser = await chromium.connectOverCDP(url);
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('Connected, but no browser context found');

  const isTarget = (p) => {
    const u = p.url();
    return u.includes('crowncoinscasino.com');
  };
  let page = ctx.pages().find(isTarget);
  if (!page && openIfMissing) {
    page = ctx.pages().find((p) => p.url() === 'about:blank') || (await ctx.newPage());
    await page.goto('https://crowncoinscasino.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  if (!page && !openIfMissing) page = ctx.pages()[0];
  if (!page) throw new Error('No crowncoins page open in the session');
  return { browser, ctx, page };
}

export function loadProfile() {
  if (!fs.existsSync(PROFILE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export function saveProfile(p) {
  fs.writeFileSync(PROFILE_PATH, JSON.stringify(p, null, 2));
  try {
    fs.chmodSync(PROFILE_PATH, 0o600);
  } catch {}
}

export function logAccount(entry) {
  try {
    fs.appendFileSync(path.join(ROOT, 'accounts.jsonl'), JSON.stringify(entry) + '\n');
  } catch {}
  let list = [];
  if (fs.existsSync(ACCOUNTS_PATH)) {
    try {
      list = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8'));
    } catch {}
  }
  list.push(entry);
  fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(list, null, 2));
}

const FIELD_LABELS = {
  firstName: 'First name',
  lastName: 'Last name',
  title: 'Title (Mr/Ms/Mrs/Other)',
  dobMonth: 'DOB month (1-12)',
  dobDay: 'DOB day (1-31)',
  dobYear: 'DOB year (e.g. 1990)',
  email: 'Email address',
  password: 'Password',
  street: 'Street address',
  city: 'City',
  state: 'State / Province (e.g. TX, or 2-letter code)',
  zip: 'ZIP / Postal code',
  country: 'Country (e.g. US)',
  phone: 'Phone number (digits only, no country code — or leave blank)',
};

/** Interactively collect profile details (Enter keeps the previous value). */
let rl = null;
let rlClosed = false;
const pending = [];
const queued = [];
function initRL() {
  if (rl) return;
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  rl.on('line', (line) => {
    const res = pending.shift();
    if (res) res(line);
    else queued.push(line);
  });
  rl.on('close', () => {
    rlClosed = true;
    while (pending.length) pending.shift()('');
  });
}

/** Interactively collect profile details (Enter keeps the previous value). */
export async function promptProfile({ required = Object.keys(FIELD_LABELS) } = {}) {
  const profile = loadProfile();
  for (const key of required) {
    const label = FIELD_LABELS[key] || key;
    const cur = profile[key] ? ` [${key === 'password' ? '****' : profile[key]}]` : '';
    const ans = (await ask(`${label}${cur}: `)).trim();
    if (ans) profile[key] = ans;
  }
  saveProfile(profile);
  return profile;
}

export function ask(question) {
  initRL();
  process.stdout.write(question);
  if (queued.length) {
    const line = queued.shift();
    process.stdout.write('\n');
    return Promise.resolve(line.trim());
  }
  if (rlClosed) return Promise.resolve('');
  return new Promise((resolve) => pending.push((line) => resolve(line.trim())));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Usable desktop bounds (cross-platform: macOS Finder desktop, Windows primary WorkingArea). */
export function desktopBounds() {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], { encoding: 'utf8' });
      const m = out.match(/(\d+),\s*(\d+),\s*(\d+),\s*(\d+)/);
      if (m) return { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]) - Number(m[1]), h: Number(m[4]) - Number(m[2]), hasTaskbar: false };
    } else if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $r=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; Write-Output "$($r.X),$($r.Y),$($r.Width),$($r.Height)"'],
        { encoding: 'utf8', timeout: 10000 }
      );
      const m = out.match(/(-?\d+),\s*(-?\d+),\s*(\d+),\s*(\d+)/);
      if (m) return { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]), hasTaskbar: true };
    }
  } catch {}
  return { x: 0, y: 0, w: Number(process.env.CC_SCREEN_W) || 1920, h: Number(process.env.CC_SCREEN_H) || 1080, hasTaskbar: true };
}

/** Grid layout for N windows: 1→1x1, 2→2x1, 3/4→2x2 (Chrome min width ~500 → fall back to 2 columns). */
export function gridLayout(slots, scr = desktopBounds()) {
  const n = Math.max(1, Number(slots) || 1);
  let cols = Math.max(n, 1);
  if (n >= 2 && scr.w / cols < 500) cols = 2;
  const rows = Math.ceil(n / cols);
  const menuBar = process.platform === 'darwin' ? 25 : 0;   // win32: WorkingArea already excludes the taskbar
  return { slots: n, cols, rows, scr, menuBar };
}

/** Bounds of the grid cell for `slot` of `slots` (slots defaults to 4 → always its own quarter). */
export function quarterBounds(slot, slots = 4) {
  const g = gridLayout(slots);
  const { cols, rows, scr, menuBar } = g;
  const n = g.slots;
  const idx = Math.max(0, Math.min(n - 1, Number(slot) || 0));
  const top0 = scr.y + menuBar;
  const usableH = Math.max(100, scr.h - menuBar);
  const w = Math.floor(scr.w / cols);
  const h = Math.floor(usableH / rows);
  const col = idx % cols, row = Math.floor(idx / cols);
  const inRow = row === rows - 1 && n % cols ? n % cols : cols;
  const rowOffset = Math.floor((scr.w - inRow * w) / 2);
  const left = scr.x + rowOffset + (row === rows - 1 && n % cols ? idx % inRow : col) * w;
  const top = top0 + row * h;
  return { left, top, width: w, height: h };
}

/** Chrome launch args so the window OPENS already inside its own quarter (passed to Vision /start as { args }). */
export function windowArgs(slot, slots = 4) {
  const b = quarterBounds(slot, slots);
  return [`--window-position=${b.left},${b.top}`, `--window-size=${b.width},${b.height}`];
}

/** Tile the Vision browser window into equal panels that fill the screen (CDP Browser.setWindowBounds — works on
 *  macOS and Windows). Layout: 1 → full; 2 → 2×1 side by side; 3 → 2×2 (last centred); 4 → 2×2 perfect grid.
 *  Chrome enforces a ~500x375 DIP minimum, so the column count falls back to 2 when panels would be too narrow. */
export async function positionWindow(page, slot, slots) {
  const scr = desktopBounds();
  let client = null, windowId = null, menuBar = 0;
  try {
    client = await page.context().newCDPSession(page);
    ({ windowId } = await client.send('Browser.getWindowForTarget'));
    await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
    if (process.platform === 'darwin') {
      // macOS menu bar height: the maximized window's top (clamped — an un-maximized window's top is arbitrary)
      const cur = (await client.send('Browser.getWindowBounds', { windowId })).bounds;
      const mb = cur && typeof cur.top === 'number' ? cur.top - scr.y : 25;
      menuBar = mb > 0 && mb <= 40 ? mb : 25;
    }
  } catch {}
  const n = Math.max(1, Number(slots) || 1);
  const idx = Math.max(0, Math.min(n - 1, Number(slot) || 0));
  let cols = Math.max(n, 1);
  if (n >= 2 && scr.w / cols < 500) cols = 2;      // Chrome minimum window width
  const rows = Math.ceil(n / cols);
  const top0 = scr.y + menuBar;
  const usableH = Math.max(100, scr.h - menuBar);
  const w = Math.floor(scr.w / cols);
  const h = Math.floor(usableH / rows);
  const col = idx % cols;
  const row = Math.floor(idx / cols);
  // last row with fewer panels → centre them
  const inRow = row === rows - 1 && n % cols ? n % cols : cols;
  const rowOffset = Math.floor((scr.w - inRow * w) / 2);
  const left = scr.x + rowOffset + (row === rows - 1 && n % cols ? (idx % inRow) : col) * w;
  const top = top0 + row * h;
  try {
    if (!client) throw new Error('no CDP session');
    await client.send('Browser.setWindowBounds', { windowId, bounds: { left, top, width: w, height: h } });
    const rb = (await client.send('Browser.getWindowBounds', { windowId })).bounds;
    return { requested: { left, top, width: w, height: h, layout: `${cols}x${rows}` }, actual: rb };
  } catch (e) {
    await page.evaluate(([x, y, ww, hh]) => { try { window.moveTo(x, y); window.resizeTo(ww, hh); } catch {} }, [left, top, w, h]).catch(() => {});
    return { requested: { left, top, width: w, height: h, layout: `${cols}x${rows}` }, fallback: true, error: e.message };
  }
}
