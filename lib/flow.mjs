// Post-signup state machine for CrownCoinsCasino:
// walks the lobby (personal details → welcome bonus → offers → phone verification → billing address →
// tutorial) until it lands on the $99.99 payment window with the tutorial fully completed.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ROOT } from './vision.mjs';
import { purchaseNumber, waitForCode, findActiveNumber, findRecentNumber, flagNumber, balance as pvaBalance } from './pvadeals.mjs';
import { waitForConfirmationLink, isConfigured as zfConfigured } from './zerofraud.mjs';
import { ask } from './ls.mjs';
import { installPaymentRoute, PAY_HOST_RE } from './payroute.mjs';
import { scheduleRebuy, rebuyConfig, accountCard, nextUnclaimedCard, claimCard } from './rebuy.mjs';

let _ocrBin;
/** Locate (or build from ocr.swift on macOS) the OCR helper; null if unavailable. */
export function ocrBin() {
  if (_ocrBin !== undefined) return _ocrBin;
  const bin = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ocr.exe' : 'ocr');   // Windows: OCR helper is macOS-only → Rive triggers drive the tutorial
  if (fs.existsSync(bin)) { _ocrBin = bin; return _ocrBin; }
  if (process.platform === 'darwin' && fs.existsSync(path.join(ROOT, 'ocr.swift'))) {
    try {
      fs.mkdirSync(path.join(ROOT, 'bin'), { recursive: true });
      execFileSync('swiftc', ['-O', path.join(ROOT, 'ocr.swift'), '-o', bin], { stdio: 'ignore', timeout: 120000 });
      if (fs.existsSync(bin)) { _ocrBin = bin; return _ocrBin; }
    } catch {}
  }
  _ocrBin = null;
  return _ocrBin;
}
const SCREEN_FILE = path.join(os.tmpdir(), `cc-screen-${process.pid}.jpg`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, label = '') =>
  Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms ${label}`)), ms)),
  ]);

// ---------------- screen + OCR ----------------
export function makeScreen(page) {
  let vp = { width: 1200, height: 589 }; // real innerWidth/innerHeight (refreshed below)
  let clientP = null;
  const getClient = async () => (clientP ||= await page.context().newCDPSession(page));
  const refreshVp = async () => {
    try {
      const v = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      if (v && v.width > 100 && v.height > 100) vp = v;
    } catch {}
    return vp;
  };
  return {
    async getVp() { return refreshVp(); },
    async shot(file = SCREEN_FILE, { cssRes = true } = {}) {
      const c = await getClient();
      const opts = { format: 'jpeg', quality: 80, optimizeForSpeed: true };
      if (cssRes) {
        await refreshVp();
        opts.clip = { x: 0, y: 0, width: vp.width, height: vp.height, scale: 1 }; // 1x CSS resolution -> smaller & faster OCR
      }
      // hide the HUD pill for the shot — its text was read by OCR and polluted the tutorial lines
      let hudPrev = null;
      try {
        hudPrev = await page.evaluate(() => {
          const h = document.getElementById('__ccHud');
          if (!h) return null;
          const d = h.style.display;
          h.style.display = 'none';
          return d || '';
        });
      } catch {}
      const r = await withTimeout(c.send('Page.captureScreenshot', opts), 6000, 'captureScreenshot');
      if (hudPrev !== null) {
        page.evaluate((d) => { const h = document.getElementById('__ccHud'); if (h) h.style.display = d; }, hudPrev).catch(() => {});
      }
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      return file;
    },
    ocr(file = SCREEN_FILE) {
      const bin = ocrBin();
      if (!bin) return [];
      const out = execFileSync(bin, [file], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
      return out
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [box, ...rest] = line.split('\t');
          const [x, y, w, h] = box.split(' ').map(Number);
          return {
            text: rest.join('\t'),
            cx: Math.round((x + w / 2) * vp.width),
            cy: Math.round((1 - (y + h / 2)) * vp.height),
          };
        });
    },
    /** OCR just a region of the screen at higher scale (for tiny buttons like "Skip tutorial"). */
    async readRegion(region, scale = 2) {
      const { x, y, w, h } = region;
      const c = await getClient();
      const r = await withTimeout(c.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, optimizeForSpeed: true, clip: { x, y, width: w, height: h, scale } }), 6000, 'shotRegion');
      const file = path.join(os.tmpdir(), `cc-region-${process.pid}.jpg`);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      const bin = ocrBin();
      if (!bin) return [];
      const out = execFileSync(bin, [file], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
      return out
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [box, ...rest] = line.split('\t');
          const [bx, by, bw, bh] = box.split(' ').map(Number);
          return { text: rest.join('\t'), cx: Math.round(x + (bx + bw / 2) * w), cy: Math.round(y + (1 - (by + bh / 2)) * h) };
        });
    },

    async read() {
      await refreshVp();
      let shotOk = true;
      try { await this.shot(); } catch { shotOk = false; }
      if (!shotOk) {
        try { await this.shot(SCREEN_FILE, { cssRes: false }); } catch {}
      }
      let lines = this.ocr();
      if (shotOk && lines.length < 2) {
        try {
          await this.shot(SCREEN_FILE, { cssRes: false });
          const more = this.ocr();
          if (more.length > lines.length) lines = more;
        } catch {}
      }
      return { lines, text: lines.map((l) => l.text).join(' | ') };
    },
  };
}

// ---------------- DOM state detection ----------------
export async function detectState(page) {
  return withTimeout(page.evaluate(() => {
    const vis = (e) => {
      if (!e) return false;
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
    };
    const txt = (e) => (e?.innerText || '').replace(/\s+/g, ' ').trim();
    const zIndex = (el) => {
      let z = 0;
      for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
        const s = getComputedStyle(e);
        const v = parseInt(s.zIndex, 10);
        if (!isNaN(v)) z = Math.max(z, v);
      }
      return z;
    };
    // true if candidate `a` paints above candidate `b`
    const above = (a, b) => {
      const za = zIndex(a.el), zb = zIndex(b.el);
      if (za !== zb) return za > zb;
      // same stacking level: later in the DOM paints on top
      return Boolean(a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) === false;
    };

    const cands = [];
    const add = (state, el, extra = {}) => {
      if (el && vis(el)) cands.push({ state, el, extra });
    };

    for (const d of [...document.querySelectorAll('[role=dialog]')].filter(vis)) {
      const t = txt(d);
      const has = (sel) => { const el = d.querySelector(sel); return !!(el && vis(el)); };
      if (has('[data-testid=payments-iframe]')) {
        const f = d.querySelector('iframe[data-testid=payments-iframe]');
        add('payment', d, { paySrc: f ? f.getAttribute('src') || '' : '' });
      } else if (has('[data-testid=storeDialog]')) add('store', d);
      else if (/confirmation email/i.test(t)) add('confirmation-email', d);
      else if (/you.?re verified/i.test(t)) add('phone-verified', d);
      else if (has('input[name^=otp]')) add('phone-otp', d);
      else if (has('input[type=tel][name=phone]')) add('phone-number', d);
      else if (/billing address/i.test(t)) add('billing-address', d);
      else if (has('[data-testid=daily-bonus-dialog]')) add('daily-bonus', d);
      else if (has('[data-testid=personal-details-first-name-input]') || /personal details/i.test(t)) add('personal-details', d);
      else if (has('[data-testid=login-enter-email-field]')) add('login', d);
      else if (has('[data-testid=welcome-bonus]') || (/claim your bonus/i.test(t) && /claim now/i.test(t))) add('welcome-bonus', d);
      else if (has('[data-testid=signup-enter-email-field]')) add('signup', d);
      else if (/verification/i.test(t) && /phone number/i.test(t)) add('phone-number', d);
      else if (/choose your settings/i.test(t)) add('settings-country', d);
      else add('unknown-dialog', d);
    }
    // event-trigger offer overlay (z 9999)
    for (const o of [...document.querySelectorAll('.eventTriggerWrapper')].filter(vis)) add('offer', o);
    // generic high-z blockers (cookie walls, promos, dropdown menus, etc.)
    for (const b of [...(document.body?.children || [])]) {
      if (!vis(b)) continue;
      const st = getComputedStyle(b);
      const r = b.getBoundingClientRect();
      const z = zIndex(b);
      const big = r.width * r.height >= innerWidth * innerHeight * 0.08;
      const clickBlocking = st.pointerEvents !== 'none';
      if (!big || z < 80 || !clickBlocking) continue;
      if (cands.some((c) => b.contains(c.el) || c.el.contains(b))) continue;
      const t = txt(b);
      if (!t && !b.querySelector('button,[role=button]')) continue;
      add('unknown-overlay', b);
    }

    // full-screen Rive tutorial canvas (no DOM text)
    const fullCanvas = [...document.querySelectorAll('canvas')].filter(vis).reverse().find((c) => {
      const r = c.getBoundingClientRect();
      return r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95;
    });
    if (fullCanvas) add('tutorial', fullCanvas);

    const body = document.body;
    // NOTE: body innerText forces a layout (~150-300ms on the casino lobby) and detectState runs EVERY tick.
    // Cheap lobby markers first; only read the full body text when the markers are absent.
    const markers = (() => {
      const el = document.querySelector('[data-testid=lobby-balance-bar], [data-testid=lobby-open-store-btn]');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 1 && r.height > 1 && s.display !== 'none' && s.visibility !== 'hidden';
    })();
    const bodyText = markers ? '' : txt(body);
    const info = { dtext: '', stacked: cands.length, tutorialOverlay: !!fullCanvas, paySrc: '', loggedIn: markers || /Log Out/i.test(bodyText) };

    if (cands.length) {
      cands.sort((a, b) => (above(a, b) ? -1 : 1));
      const hitAt = (el, fx, fy) => {
        const r = el.getBoundingClientRect();
        const x = Math.min(innerWidth - 1, Math.max(1, Math.round(r.left + r.width * fx)));
        const y = Math.min(innerHeight - 1, Math.max(1, Math.round(r.top + r.height * fy)));
        const hit = document.elementFromPoint(x, y);
        return Boolean(hit && (el.contains(hit) || hit.contains(el)));
      };
      const hitVisible = (el) => [[0.5, 0.5], [0.5, 0.25], [0.25, 0.5], [0.75, 0.5], [0.5, 0.75]].some(([fx, fy]) => hitAt(el, fx, fy));
      // a dialog stacked UNDER another one is still hit-visible at its edges (a small phone dialog sits in the middle of the
      // store dialog) → prefer the candidate that owns its own centre point before falling back to edge hits
      const top = cands.find((c) => hitAt(c.el, 0.5, 0.5)) || cands.find((c) => hitVisible(c.el)) || cands[0];
      info.dtext = txt(top.el).slice(0, 220);
      info.paySrc = top.extra?.paySrc || '';
      info.states = cands.map((c) => c.state);
      return { state: top.state, info };
    }

    let state = 'unknown';
    if (markers) state = 'lobby';
    else if (/can.t be reached|ERR_|No internet|temporarily down/i.test(bodyText)) state = 'network-error';
    else if (/email verification|email was verified successfully/i.test(bodyText)) state = 'verify-page';
    else if (info.loggedIn) state = 'lobby';
    else if (/\bJOIN US\b/i.test(bodyText) && /\bLOG[\s-]?IN\b/i.test(bodyText)) state = 'landing';
    return { state, info };
  }), 8000, 'detectState');
}

// ---------------- small DOM helpers ----------------
async function jsClick(page, selector) {
  const loc = page.locator(selector).first();
  if (await loc.count().catch(() => 0)) {
    if ((await loc.isVisible().catch(() => false)) && (await loc.isEnabled().catch(() => false))) {
      try {
        await loc.click({ timeout: 2500 });
        return { ok: true, how: 'locator' };
      } catch {}
      try {
        await loc.click({ timeout: 1500, force: true });
        return { ok: true, how: 'force' };
      } catch {}
    } else {
      // visible/enabled check failed -> report but try a JS click below
    }
  }
  return page.evaluate((selector) => {
    const vis = (e) => {
      const r = e.getBoundingClientRect();
      const st = getComputedStyle(e);
      return r.width > 1 && r.height > 1 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const els = [...document.querySelectorAll(selector)].filter(vis);
    const el = els.find((e) => !e.disabled && e.getAttribute('aria-disabled') !== 'true');
    if (!el) return { ok: false, reason: els.length ? 'disabled' : 'notfound' };
    el.scrollIntoView({ block: 'center' });
    el.click();
    return { ok: true, how: 'js' };
  }, selector);
}

/** Click the first VISIBLE, ENABLED button/role=button whose text matches re (Playwright click, trusted). */
async function clickEnabledButton(page, re, { scope = 'body' } = {}) {
  const pick = await page.evaluate(
    ({ src, flags, scope }) => {
      document.querySelectorAll('[data-cc-click]').forEach((e) => e.removeAttribute('data-cc-click'));
      const rx = new RegExp(src, flags);
      const vis = (e) => {
        const r = e.getBoundingClientRect();
        const s = getComputedStyle(e);
        return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.pointerEvents !== 'none';
      };
      const isDisabled = (b) => b.disabled === true || b.getAttribute('aria-disabled') === 'true' || /disabled/i.test(b.className || '');
      const root = document.querySelector(scope) || document;
      const btns = [...root.querySelectorAll('button,[role=button],a')].filter(vis).filter((b) => rx.test((b.innerText || '').trim()));
      const enabled = btns.find((b) => !isDisabled(b));
      const disabledTexts = btns.filter((b) => isDisabled(b)).map((b) => (b.innerText || '').trim().slice(0, 30));
      if (!enabled) return { ok: false, disabled: disabledTexts.slice(0, 8) };
      enabled.setAttribute('data-cc-click', '1');
      enabled.scrollIntoView({ block: 'center' });
      return { ok: true, text: (enabled.innerText || '').trim().slice(0, 40), skippedDisabled: disabledTexts.slice(0, 8) };
    },
    { src: re.source, flags: re.flags, scope }
  );
  if (!pick.ok) return pick;
  const target = page.locator('[data-cc-click="1"]').first();
  try {
    await target.click({ timeout: 2500 });
  } catch {
    try {
      await target.click({ timeout: 1500, force: true });
    } catch {
      await page.evaluate(() => document.querySelector('[data-cc-click="1"]')?.click());
    }
  }
  return pick;
}

/** Wait (in-page) until a visible+enabled button matching re exists, then click it. Returns true on click. */
async function clickWhenEnabled(page, re, { scope = 'body', timeout = 6000 } = {}) {
  const ok = await page
    .waitForFunction(
      ({ src, flags, scope }) => {
        const rx = new RegExp(src, flags);
        const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
        const isDis = (b) => b.disabled === true || b.getAttribute('aria-disabled') === 'true' || /disabled/i.test(b.className || '');
        const root = document.querySelector(scope) || document;
        return [...root.querySelectorAll('button,[role=button],a')].some((b) => vis(b) && rx.test((b.innerText || '').trim()) && !isDis(b));
      },
      { src: re.source, flags: re.flags, scope },
      { timeout, polling: 100 }
    )
    .then(() => true)
    .catch(() => false);
  if (!ok) return false;
  return (await clickEnabledButton(page, re, { scope })).ok;
}

const STATE_NAMES = {
  US: 'Texas', // overwritten by profile.stateName when given
};
const US_STATES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan',
  MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
  NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
  OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
  TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia',
  WI: 'Wisconsin', WY: 'Wyoming',
};

const __mousePos = new WeakMap();
/** Curved, jittered mouse movement to (x, y) inside the page viewport. */
async function humanMoveTo(page, x, y, { steps } = {}) {
  // tell the manual-control watcher this movement is automation-generated (avoid false "manual control")
  await page.evaluate(() => { window.__ccAutoMove = Date.now(); }).catch(() => {});
  const cur = __mousePos.get(page) || { x: 300 + Math.random() * 250, y: 240 + Math.random() * 160 };
  const n = steps || 10 + Math.floor(Math.random() * 8);
  const mx = cur.x + (x - cur.x) * (0.35 + Math.random() * 0.3) + (Math.random() - 0.5) * Math.min(140, Math.abs(x - cur.x) + 50);
  const my = cur.y + (y - cur.y) * (0.35 + Math.random() * 0.3) + (Math.random() - 0.5) * Math.min(90, Math.abs(y - cur.y) + 40);
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const px = Math.round((1 - t) * (1 - t) * cur.x + 2 * (1 - t) * t * mx + t * t * x + (Math.random() - 0.5) * 4);
    const py = Math.round((1 - t) * (1 - t) * cur.y + 2 * (1 - t) * t * my + t * t * y + (Math.random() - 0.5) * 4);
    await page.mouse.move(px, py).catch(() => {});
    await sleep(8 + Math.floor(Math.random() * 18));
  }
  __mousePos.set(page, { x, y });
  await page.evaluate(() => { window.__ccAutoMove = Date.now(); }).catch(() => {});
}

/** Human-like click: scroll into view, hover near, curve onto the element with jitter, press with a natural delay. */
async function humanClick(page, loc, { settle = 130 } = {}) {
  // Element-based click (Playwright actionability: visible, stable, enabled, receives events, auto-retry).
  // Clicking by raw screen coordinates (boundingBox + mouse.down/up) silently MISSED whenever a cover/iframe/dialog
  // sat at those coords or the layout shifted — "COMPLETE PURCHASE is there" but nothing happened.
  // For realism we still glide the mouse near the element, then let Playwright click it (it re-resolves the element,
  // scrolls it into view and retries while something intercepts the point).
  try {
    await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const box = await loc.boundingBox({ timeout: 2500 }).catch(() => null);
    if (box) {
      const cx = box.x + box.width * (0.35 + Math.random() * 0.3);
      const cy = box.y + box.height * (0.35 + Math.random() * 0.3);
      await humanMoveTo(page, cx, cy, { steps: 5 + Math.floor(Math.random() * 4) }).catch(() => {});
      await sleep(40 + Math.floor(Math.random() * 90));
    }
    // optional fully-human path (CC_HUMAN_CURSOR=1): frame-correct hit-test → paced bezier → mouse down/up.
    // Default stays on locator.click() because it auto-retries when something intercepts the point.
    if (process.env.CC_HUMAN_CURSOR === '1') {
      const pt = await loc
        .evaluate((el) => {
          const r = el.getBoundingClientRect();
          const x = r.left + r.width * (0.35 + Math.random() * 0.3);
          const y = r.top + r.height * (0.35 + Math.random() * 0.3);
          const h = document.elementFromPoint(x, y);
          const hit = Boolean(h && (h === el || el.contains(h) || h.contains(el)));
          const fe = window.frameElement ? window.frameElement.getBoundingClientRect() : { left: 0, top: 0 };
          return hit ? { x: x + fe.left, y: y + fe.top } : null;   // frame-local → page coords
        })
        .catch(() => null);
      if (pt) {
        await humanMoveTo(page, pt.x + (Math.random() - 0.5) * 6, pt.y + (Math.random() - 0.5) * 6, { steps: 4 }).catch(() => {});
        await sleep(40 + Math.floor(Math.random() * 80));
        await page.mouse.down().catch(() => {});
        await sleep(35 + Math.floor(Math.random() * 65));
        await page.mouse.up().catch(() => {});
        await sleep(settle);
        return true;
      }
    }
    try {
      await loc.click({ timeout: 2500 });
      await sleep(settle);
      return true;
    } catch (e) {
      // intercepted / unstable → JS click on the element (always dispatches the handler)
      const js = await loc.evaluate((el) => { el.click(); return true; }).catch(() => false);
      if (js) {
        console.log(`  [click] locator.click failed (${String((e && e.message) || e).split('\n')[0].slice(0, 70)}) → JS click`);
        await sleep(settle);
        return true;
      }
      return false;
    }
  } catch {
    try { await loc.click({ timeout: 2000, force: true }); await sleep(settle); return true; } catch { return false; }
  }
}

/** Human typing via Vision's CDP Extra `Input.typeText { text, minDelay, maxDelay }` — real per-key events with
 *  human-ish delays (Vision docs: CDP Extras → Input.typeText). Falls back to a single insertText when the extra
 *  is unavailable (older Vision / plan without CDP Extras). */
async function typeHuman(page, text, { minDelay = 45, maxDelay = 135 } = {}) {
  const t = String(text ?? '');
  try {
    const client = await (page.__ccCdpClient || (page.__ccCdpClient = page.context().newCDPSession(page)));
    await client.send('Input.typeText', { text: t, minDelay, maxDelay });
    return true;
  } catch {
    try { await page.keyboard.insertText(t); return true; } catch { return false; }
  }
}

/** Human-paced paste: click, pause, select-all+delete, pause, paste the value in one insert event, pause. */
export async function humanPaste(page, target, value, { settle = 300, click = true } = {}) {
  const loc = typeof target === 'string' ? page.locator(target) : target;
  const val = String(value ?? '');
  const jit = (a, b) => a + Math.floor(Math.random() * (b - a));
  try {
    if (click) {
      const ok = await humanClick(page, loc, { settle: 0 });
      if (!ok) await loc.focus().catch(() => {});
      await sleep(jit(130, 220));
    }
    await loc.press('Meta+A', { timeout: 2500 }).catch(() => {});
    await sleep(jit(35, 70));
    await loc.press('Backspace', { timeout: 2500 }).catch(() => {});
    await sleep(jit(60, 120));
    // if select-all missed (field re-rendered / autofilled) the insert below would APPEND to the old value —
    // so make sure the field is really empty first
    const cleared = await loc.inputValue({ timeout: 2500 }).catch(() => '');
    if (cleared) {
      await loc.fill('', { timeout: 2500 }).catch(() => {});
      await sleep(40);
    }
    await typeHuman(page, val);
    await sleep(jit(90, 150));
    const got = await loc.inputValue({ timeout: 2500 }).catch(() => null);
    if (got !== null) {
      // numeric-ish values (phone / date / cvv) may be reformatted by the site → compare digits;
      // everything else (email, name, url) must match EXACTLY ('' === '' made digit-strip pass for emails!)
      const digits = (s) => String(s).replace(/\D/g, '');
      const numeric = /^[0-9][0-9\s().+-]*$/.test(val);
      const same = got === val || (numeric && digits(got) === digits(val));
      if (!same) {
        await loc.fill(val, { timeout: 2500 }).catch(() => {});
        await sleep(80);
      }
    }
  } catch {
    try { await loc.fill(val, { timeout: 2500 }).catch(() => {}); } catch {}
  }
  await sleep(settle + jit(0, 150));
}

const setNative = (el, value) => {
  const setter = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};

// ---------------- actions ----------------
async function fillNameDobTitle(page, profile) {
  const log = [];
  const valOf = async (sel) => page.evaluate((sel) => document.querySelector(`${sel}`)?.value ?? null, sel).catch(() => null);

  const setPlain = async (sel, want, label) => {
    for (let i = 0; i < 3; i++) {
      const cur = await valOf(sel);
      if (cur === want) return true;
      log.push(`${label}: had "${cur}", refilling`);
      await humanPaste(page, page.locator(sel), want, { settle: 260 });
      await sleep(250);
    }
    return (await valOf(sel)) === want;
  };

  // first / last name — verify each box
  await setPlain('[data-testid=personal-details-first-name-input]', profile.firstName || '', 'first');
  await setPlain('[data-testid=personal-details-last-name-input]', profile.lastName || '', 'last');

  // DOB masked input: type digits only (MMDDYYYY), verify, clear+retry if different
  const dobWant = `${String(profile.dobMonth).padStart(2, '0')}/${String(profile.dobDay).padStart(2, '0')}/${profile.dobYear}`;
  const dobDigits = `${String(profile.dobMonth).padStart(2, '0')}${String(profile.dobDay).padStart(2, '0')}${profile.dobYear}`;
  for (let i = 0; i < 3; i++) {
    const cur = await valOf('[data-testid=personal-details-date-of-birth-input]');
    if (cur === dobWant) break;
    log.push(`dob: had "${cur}", refilling`);
    const dob = page.locator('[data-testid=personal-details-date-of-birth-input]');
    await dob.click({ timeout: 2500 }).catch(() => {});
    await page.keyboard.press('Meta+a').catch(() => {});
    for (let k = 0; k < 12; k++) await page.keyboard.press('Backspace').catch(() => {});
    await dob.type(dobDigits, { delay: 80 }).catch(() => {});
    await page.locator('[data-testid=personal-details-first-name-input]').click({ timeout: 2500 }).catch(() => {});
    await sleep(300);
  }

  // title select — verify
  const wantTitle = (profile.title || 'Mr').toLowerCase().replace(/\.$/, '');
  const selLoc = page.locator('[data-testid=personal-details-title-select]');
  if (await selLoc.count().catch(() => 0)) {
    for (let i = 0; i < 3; i++) {
      const opts = await selLoc.evaluate((el) => [...el.options].map((o) => ({ v: o.value, t: o.text.trim(), d: o.disabled }))).catch(() => []);
      const hit = opts.find((o) => !o.d && (o.v.toLowerCase().replace(/\.$/, '') === wantTitle || o.t.toLowerCase().replace(/\.$/, '') === wantTitle));
      const cur = await selLoc.inputValue().catch(() => '');
      if (hit && cur === hit.v) break;
      if (hit) await selLoc.selectOption(hit.v, { timeout: 2500 }).catch(() => {});
      await sleep(250);
    }
  }
  return log;
}

async function submitPersonalDetailsModal(page) {
  // personal panel -> NEXT / COMPLETE SIGN UP ; billing panel -> SUBMIT
  const r = await clickEnabledButton(page, /^(next|complete sign up|submit|continue)$/i, { scope: 'body' });
  return r.ok;
}

async function readBilling(page) {
  return page.evaluate(() => {
    const topDlg=()=>{const v=e=>{const r=e.getBoundingClientRect();const st=getComputedStyle(e);return r.width>1&&r.height>1&&st.visibility!=='hidden'&&st.display!=='none';};const z=el=>{let m=0;for(let e=el;e&&e!==document.documentElement;e=e.parentElement){const q=parseInt(getComputedStyle(e).zIndex,10);if(!isNaN(q))m=Math.max(m,q);}return m;};return [...document.querySelectorAll('[role=dialog]')].filter(v).sort((a,b)=>z(b)-z(a))[0];};
    const d = topDlg();
    if (!d) return {};
    const val = (sel) => d.querySelector(sel)?.value || '';
    const streetInput = d.querySelector('#street');
    const streetBox = streetInput?.closest('[class*=container]');
    const streetTxt = streetBox?.innerText.replace(/\s+/g, ' ').trim() || '';
    const chipEl = streetBox?.querySelector('[data-value]');
    const chip = chipEl ? chipEl.getAttribute('data-value') || '' : streetInput?.value || '';
    const stateTxt = d.querySelector('[data-testid=State-input]')?.closest('[class*=container]')?.innerText.replace(/\s+/g, ' ').trim() || '';
    const cityTxt = d.querySelector('[data-testid=city-input]')?.closest('[class*=container]')?.innerText.replace(/\s+/g, ' ').trim() || '';
    return {
      street: val('#street'), streetTxt, streetChip: chip, zip: val('#zipCode'), territory: val('input[name=territoryKey]'),
      city: val('input[name=city]'), stateTxt, cityTxt,
    };
  });
}

const billingOk = (v, profile) => {
  const st = (profile.state || 'TX').toUpperCase();
  const chip = (v && v.streetChip) || '';
  return Boolean(
    v &&
      chip.length > 0 && chip.length <= 50 && /\d/.test(chip) && /st|ave|rd|dr|ln|blvd|way|ct|pl/i.test(chip) &&
      /^\d{5}$/.test(v.zip || '') &&
      (v.territory || '').toUpperCase().endsWith('_' + st) &&
      (v.city || '').length > 1
  );
};

async function fillZip(page, profile) {
  const zip = String(profile.zip || '78701');
  const loc = page.locator('#zipCode').first();
  if (await loc.count().catch(() => 0)) await humanPaste(page, loc, zip, { settle: 360 });
  else {
    await page.evaluate((z) => {
      const el = document.querySelector('#zipCode');
      if (!el) return;
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, z);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, zip).catch(() => {});
  }
  await sleep(225);
}

/** Pick a react-select option whose text matches (trusted Playwright click on the marked option). */
async function clickOption(page, text) {
  const marked = await page.evaluate((text) => {
    document.querySelectorAll('[data-cc-opt]').forEach((e) => e.removeAttribute('data-cc-opt'));
    const rx = new RegExp(text, 'i');
    const opts = [...document.querySelectorAll('[role=option]')].filter((o) => rx.test(o.innerText || '') && o.getAttribute('aria-disabled') !== 'true');
    if (!opts.length) return { ok: false };
    opts[0].setAttribute('data-cc-opt', '1');
    opts[0].scrollIntoView({ block: 'nearest' });
    return { ok: true, text: (opts[0].innerText || '').trim().slice(0, 50) };
  }, text);
  if (!marked.ok) return marked;
  const loc = page.locator('[data-cc-opt="1"]').first();
  try { await loc.click({ timeout: 2000 }); } catch { await loc.click({ timeout: 1500, force: true }).catch(() => page.evaluate(() => document.querySelector('[data-cc-opt]')?.click())); }
  return marked;
}

async function pickState(page, stateName) {
  await page.evaluate(() => { const el = document.querySelector('[data-testid=State-input]'); el?.focus(); el?.click(); });
  await sleep(250);
  await page.keyboard.type(stateName, { delay: 70 }).catch(() => {});
  await sleep(450);
  await clickOption(page, stateName);
  await sleep(350);
}

async function pickCity(page, city) {
  await page.evaluate(() => { const el = document.querySelector('[data-testid=city-input]'); el?.focus(); el?.click(); });
  await sleep(250);
  await page.keyboard.type(city, { delay: 70 }).catch(() => {});
  await sleep(400);
  await clickOption(page, city);
  await sleep(300);
}

async function fillBillingAddress(page, profile) {
  const street = (profile.street || '123 Main St').trim();
  const city = (profile.city || 'Austin').trim();
  const stateAbbr = (profile.state || 'TX').toUpperCase();
  const stateName = profile.stateName || US_STATES[stateAbbr] || stateAbbr;
  const zip = String(profile.zip || '').trim();
  const notes = [];
  const queries = [`${street} ${city} ${stateAbbr}`, `${street} ${city}`, street];
  const chipOk = (chip) => Boolean(chip && chip.length > 0 && /\d/.test(chip));

  const typeStreet = async (q) => {
    await sleep(180);
    await page.keyboard.type(q, { delay: 62 }).catch(() => {});
    await page
      .waitForFunction(() => document.querySelectorAll('[role=option]').length > 0, undefined, { timeout: 2500, polling: 60 })
      .catch(() => {});
    const pick = await page.evaluate(
      ({ city, stateAbbr, street }) => {
        const opts = [...document.querySelectorAll('[role=option]')];
        const en = opts.filter((o) => o.getAttribute('aria-disabled') !== 'true');
        if (!en.length) return { ok: false, disabled: opts.length };
        const firstWord = street.toLowerCase().split(' ')[0];
        const scored = en
          .map((o) => {
            const t = (o.innerText || '').replace(/\s+/g, ' ').trim();
            const tl = t.toLowerCase();
            let score = 0;
            if (tl.includes(city.toLowerCase())) score += 3;
            if (tl.includes(stateAbbr.toLowerCase())) score += 2;
            if (tl.includes(firstWord)) score += 1;
            return { o, t, score };
          })
          .sort((a, b) => b.score - a.score);
        document.querySelectorAll('[data-cc-opt]').forEach((e) => e.removeAttribute('data-cc-opt'));
        scored[0].o.setAttribute('data-cc-opt', '1');
        scored[0].o.scrollIntoView({ block: 'nearest' });
        return { ok: true, text: scored[0].t.slice(0, 60), skippedDisabled: opts.length - en.length };
      },
      { city, stateAbbr, street }
    );
    if (pick.ok) {
      const loc = page.locator('[data-cc-opt="1"]').first();
      try { await loc.click({ timeout: 2000 }); } catch { await loc.click({ timeout: 1500, force: true }).catch(() => page.evaluate(() => document.querySelector('[data-cc-opt]')?.click())); }
    }
    notes.push(pick.ok ? `picked "${pick.text}"${pick.skippedDisabled ? ` (${pick.skippedDisabled} disabled)` : ''}` : 'no options');
    await sleep(500);
  };

  // best-effort extras + ZIP is authoritative (must equal the card's zip) -> refill it LAST
  const enforce = async (v) => {
    if (String(v.zip || '') !== zip) { await fillZip(page, profile); v = await readBilling(page); }
    if (!(v.city || '').length) { await pickCity(page, city); v = await readBilling(page); }
    if (!(v.territory || '').toUpperCase().endsWith('_' + stateAbbr)) { await pickState(page, stateName); v = await readBilling(page); }
    if (String(v.zip || '') !== zip) { await fillZip(page, profile); v = await readBilling(page); }
    return v;
  };
  const done = (v) => chipOk(v.streetChip) && String(v.zip || '') === zip && (v.city || '').length > 1;

  let v = await readBilling(page);
  for (let attempt = 1; attempt <= 4 && !done(v); attempt++) {
    if (chipOk(v.streetChip)) {
      v = await enforce(v);   // street text already there — just fix city/state and force the exact zip
      if (done(v)) break;
    }
    // clear the street combobox completely and retype
    await page.locator('[role=dialog] #street').click({ timeout: 2500, force: true }).catch(() => {});
    for (let k = 0; k < 6; k++) {
      const st = await page.evaluate(() => {
        const i = document.querySelector('#street');
        if (!i) return { len: 0, chip: 0 };
        i.focus();
        const l = (i.value || '').length;
        try { i.setSelectionRange(0, l); } catch {}
        const chip = (i.closest('[class*=container]')?.querySelector('[data-value]')?.getAttribute('data-value') || '').length;
        return { len: l, chip };
      });
      if (st.len === 0 && st.chip === 0) break;
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(180);
    }
    await sleep(150);
    await typeStreet(queries[Math.min(attempt - 1, queries.length - 1)]);
    v = await readBilling(page);
  }

  // last resort: no chip yet -> type the plain street once more and take the closest suggestion
  if (!chipOk(v.streetChip)) {
    await typeStreet(street);
    v = await readBilling(page);
  }
  // accept the closest match; only the ZIP has to be exact
  v = await enforce(v);
  const ok = done(v);
  notes.push(`final street="${(v.streetChip || '').slice(0, 40)}" city="${v.city || ''}" state="${v.territory || ''}" zip="${v.zip}"${String(v.zip || '') === zip ? '' : ' (zip mismatch!)'}`);
  return { ...v, notes, ok };
}

/**
 * Streamer mode: blur the payment (securepay) iframe while the automation enters card details, so a live stream
 * never shows the full card number / CVV / name. Injects a CSS filter into the securepay frame(s); removed after.
 */
async function streamerBlurPayment(page, on) {
  try {
    const frames = allFrames(page).filter((f) => /securepay/.test(f.url()));
    for (const f of frames) {
      await f
        .evaluate((on) => {
          const id = '__ccStreamerBlur';
          const had = document.getElementById(id);
          if (!on) {
            if (had) had.remove();
            return;
          }
          const st = had || document.createElement('style');
          st.id = id;
          st.textContent = 'html{filter:blur(7px) !important;transition:filter .15s linear}';
          if (!had) (document.head || document.documentElement).appendChild(st);
        }, on)
        .catch(() => {});
    }
  } catch {}
}

/**
 * Click at (fx, fy) fractions of an element's box — ELEMENT-relative via locator.click({ position }) so Playwright
 * re-resolves the element, scrolls it into view and verifies it actually receives the event (a stale rect / cover
 * used to swallow raw screen-coordinate clicks). Falls back to a raw point click if the element is intercepted
 * (e.g. a transparent cover sits on the canvas, where the tap must still land).
 */
export async function clickElFraction(page, selector, fx, fy, { settle = 0 } = {}) {
  try {
    const loc = typeof selector === 'string' ? page.locator(selector).first() : selector;
    if (!(await loc.count().catch(() => 0))) return null;
    await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const box = await loc.boundingBox({ timeout: 2000 }).catch(() => null);
    if (!box || box.width < 2 || box.height < 2) return null;
    const px = Math.min(box.width - 1, Math.max(1, box.width * fx));
    const py = Math.min(box.height - 1, Math.max(1, box.height * fy));
    const pt = { x: Math.round(box.x + px), y: Math.round(box.y + py), w: Math.round(box.width), h: Math.round(box.height) };
    let clicked = false;
    try { await loc.click({ position: { x: px, y: py }, timeout: 2500 }); clicked = true; } catch {}
    if (!clicked) await page.mouse.click(pt.x, pt.y).catch(() => {});
    if (settle) await sleep(settle);
    return pt;
  } catch { return null; }
}

// ---------------- tutorial (Rive FTUE driven by clicking its buttons) ----------------
const TUTORIAL_RULES = [
  { re: /skip tutorial/i, kind: 'line' },
  { re: /here we have|2 game modes/i, kind: 'line' },
  { re: /crown coins mode|spin & win for fun/i, kind: 'game-tile' },
  { re: /let.s switch to our 2nd mode|awesome!/i, kind: 'switch' },
  { re: /sweep coins mode|redeem your|real cash/i, kind: 'line' },
  { re: /what a win|let.s redeem your win/i, kind: 'line' },
  { re: /redeemable balance|get verified/i, kind: 'line' },
  { re: /need more coins|visit our store/i, kind: 'line' },
  { re: /you.re all set|good luck/i, kind: 'line' },
];

async function tutorialOverlayVisible(page) {
  return page.evaluate(() => {
    const vis = (e) => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    return [...document.querySelectorAll('canvas')].filter(vis).some((c) => {
      const r = c.getBoundingClientRect();
      return r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95;
    });
  });
}

async function clickSwitch(page) {
  // element-based click (Playwright re-resolves + checks the switch actually receives the event)
  const loc = page.locator('.game-type-switch, #switcher').first();
  if (await loc.count().catch(() => 0)) {
    try { await loc.click({ timeout: 2500 }); return; } catch {}
    const pt = await clickElFraction(page, '.game-type-switch, #switcher', 0.5, 0.5).catch(() => null);
    if (pt) return;
  }
  await page.mouse.click(780, 47).catch(() => {});   // last-resort blind point
}

/** Clicks through the whole FTUE tutorial until its overlay disappears. */
export async function runTutorial(page, ctx) {
  const scr = ctx.screen || (ctx.screen = makeScreen(page));
  const log = ctx.log || console.log;
  log('  [tutorial] overlay detected, driving through it ...');

  const overlayGone = async () => !(await tutorialOverlayVisible(page));

  // ---- helpers -----------------------------------------------------------------
  /** find the Rive instance behind the full-screen tutorial canvas (React fiber hooks) */
  const getRive = () =>
    page.evaluate(() => {
      const full = [...document.querySelectorAll('canvas')].filter((c) => { const r = c.getBoundingClientRect(); return r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95; });
      for (const c of full) {
        const key = Object.keys(c).find((k) => k.startsWith('__react'));
        if (!key) continue;
        let f = c[key], n = 0;
        while (f && n < 60) {
          let h = f.memoizedState, i = 0;
          while (h && i < 25) {
            const v = h.memoizedState === undefined ? h : h.memoizedState;
            const cand = v && typeof v === 'object' ? (typeof v.stateMachineInputs === 'function' ? v : v.current && typeof v.current.stateMachineInputs === 'function' ? v.current : null) : null;
            if (cand) {
              window.__ccRive = cand;
              const sm = (cand.playingStateMachineNames && cand.playingStateMachineNames[0]) || 'State Machine 1';
              let ins = [];
              try { ins = cand.stateMachineInputs(sm) || []; } catch (e) {}
              return { inputs: ins.map((x) => x.name) };
            }
            i++; h = h.next;
          }
          f = f.return; n++;
        }
      }
      return null;
    }).catch(() => null);

  const fire = (name) =>
    page.evaluate((name) => {
      const inst = window.__ccRive;
      if (!inst) return false;
      try {
        const sm = (inst.playingStateMachineNames && inst.playingStateMachineNames[0]) || 'State Machine 1';
        const inp = (inst.stateMachineInputs(sm) || []).find((x) => x.name === name);
        if (!inp) return false;
        if (typeof inp.fire === 'function') inp.fire(); else inp.value = true;
        return true;
      } catch (e) { return false; }
    }, name).catch(() => false);

  const clickCanvasFrac = async (fx, fy) => {
    const r = await clickElFraction(page, 'canvas', fx, fy).catch(() => null);
    return r;
  };

  // ---- 1) Rive skip input (no clicks, no OCR) ---------------------------------
  const rive = await getRive();
  if (rive) {
    log(`  [tutorial] Rive inputs: ${rive.inputs.join(', ').slice(0, 160)}`);
    if (rive.inputs.some((n) => /skip/i.test(n))) {
      log('  [tutorial] firing skip input ...');
      await fire(rive.inputs.find((n) => /skip/i.test(n)));
      for (let i = 0; i < 8; i++) { await sleep(250); if (await overlayGone()) { log('  [tutorial] skipped via Rive skip input'); return true; } }
    }
  }

  // ---- 2) blind element-relative click on the "Skip tutorial" button (top-right ~89%, 3.2%) ----
  for (let i = 0; i < 3; i++) {
    if (await overlayGone()) { log('  [tutorial] skipped'); return true; }
    const found = await page.evaluate(() => {
      document.querySelectorAll('[data-cc-tutcanvas]').forEach((e) => e.removeAttribute('data-cc-tutcanvas'));
      const c = [...document.querySelectorAll('canvas')].find((x) => { const r = x.getBoundingClientRect(); return r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95; });
      if (!c) return false;
      c.setAttribute('data-cc-tutcanvas', '1');
      return true;
    });
    if (!found) break;
    const pt = await clickElFraction(page, '[data-cc-tutcanvas="1"]', 0.89, 0.032).catch(() => null);
    if (!pt) break;
    await sleep(420);
    if (await overlayGone()) { log(`  [tutorial] skipped via canvas Skip button (89%, 3.2%) at ${pt.x},${pt.y}`); return true; }
  }

  // ---- 3) drive the tutorial forward with Rive state-machine triggers (no OCR) ----
  if (rive) {
    const seq = ['cc_mode_intro', 'open_slot', 'cc_spin_intro', 'cc_spin', 'cc_spin', 'switch_mode_intro', 'toggle_switch', 'cc_to_sc_animation', 'sc_mode_intro', 'sc_spin_intro', 'sc_spin', 'sc_spin', 'sc_spin', 'redeem_intro', 'redeem_page', 'store_intro', 'all_set_popup'];
    const avail = seq.filter((n) => rive.inputs.includes(n));
    if (avail.length) {
      log(`  [tutorial] skipping via Rive triggers (${avail.length}) ...`);
      for (const name of avail) {
        if (await overlayGone()) { log('  [tutorial] finished via Rive triggers'); return true; }
        await fire(name);
        await sleep(900);
      }
      if (await overlayGone()) { log('  [tutorial] finished via Rive triggers'); return true; }
    }
  }

  // ---- 4) OCR walkthrough as the last resort ---------------------------------
  let lastKey = '';
  let sameCount = 0;
  for (let i = 0; i < 90; i++) {
    if (await overlayGone()) { log('  [tutorial] overlay gone -> tutorial finished'); return true; }
    await sleep(300);
    const { lines, text } = await scr.read();
    if (!text) continue;
    const rule = TUTORIAL_RULES.find((r) => r.re.test(text));
    if (rule) {
      const key = `${rule.kind}:${rule.re.source}`;
      sameCount = key === lastKey ? sameCount + 1 : 1;
      lastKey = key;
      if (rule.kind === 'switch') {
        await clickSwitch(page);
        log('  [tutorial] clicked the CC <-> SC switch');
      } else if (rule.kind === 'game-tile') {
        const tile = lines.find((l) => /spinning/i.test(l.text)) || lines.find((l) => /crowns/i.test(l.text));
        const vp = await scr.getVp();
        const p = tile ? { x: tile.cx, y: tile.cy } : { x: Math.round(vp.width * 0.41), y: Math.round(vp.height - 45) };
        await page.mouse.click(p.x, p.y);
        log(`  [tutorial] clicked the "Spinning Crowns" tile at ${p.x},${p.y}`);
      } else {
        const line = lines.find((l) => rule.re.test(l.text)) || lines[0];
        await page.mouse.click(line.cx, line.cy);
        log(`  [tutorial] clicked dialogue "${line.text.slice(0, 40)}"`);
      }
      await sleep(sameCount > 2 ? 700 : 420);
      continue;
    }
    const spin = lines.find((l) => { const t = l.text.trim(); return /^spin/i.test(t) && t.length <= 9 && !/times/i.test(t); });
    if (spin) { await page.mouse.click(spin.cx, spin.cy); log('  [tutorial] clicked SPIN'); await sleep(600); continue; }
    sameCount++;
    if (lastKey !== 'unknown:' + text.slice(0, 60)) { lastKey = 'unknown:' + text.slice(0, 60); log(`  [tutorial] unrecognised step — OCR: "${text.slice(0, 120)}"`); }
    if (sameCount % 3 === 0) {
      const vp = await scr.getVp();
      const body = lines.filter((l) => l.text.trim().length >= 4 && l.cy > vp.height * 0.12 && l.cy < vp.height * 0.88).sort((a, b) => b.text.length - a.text.length)[0];
      const p = body ? { x: body.cx, y: body.cy } : { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
      log(`  [tutorial] fallback click at ${p.x},${p.y}`);
      await page.mouse.click(p.x, p.y);
      await sleep(375);
    }
  }
  const done = await overlayGone();
  log(`  [tutorial] loop ended (overlay ${done ? 'gone' : 'STILL VISIBLE'})`);
  return done;
}

// ---------------- phone verification (pvadeals OTP) ----------------
async function fillTelAndCheckbox(page, digits) {
  const tel = page.locator('[role=dialog] input[type=tel][name=phone]').first();
  if (await tel.count().catch(() => 0)) {
    await humanPaste(page, tel, digits, { settle: 320 });
  } else {
    await page.evaluate((d) => {
      const dlg = document.querySelector('[role=dialog]');
      if (!dlg) return;
      const t = dlg.querySelector('input[type=tel][name=phone]');
      if (!t) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      t.focus();
      setter.call(t, '');
      t.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(t, d);
      t.dispatchEvent(new Event('input', { bubbles: true }));
      t.dispatchEvent(new Event('change', { bubbles: true }));
    }, digits);
  }
  await sleep(250);
  await page.evaluate(() => {
    const dlg = document.querySelector('[role=dialog]');
    const cb = dlg?.querySelector('input[type=checkbox]');
    if (cb && !cb.checked) cb.click();
  });
  await sleep(180);
}

const PHONE_REJECT_RE = /already|in use|has been used|was used|registered|not eligible|invalid (?:phone|number|mobile)|not (?:a )?valid|try another|not supported|too many|limit reached/i;

/** Read any phone-number rejection message the site is showing (e.g. "This phone number is already in use"). */
async function phoneRejected(page) {
  return page
    .evaluate(() => {
      const parts = [];
      for (const sel of ['[role=alert]', '[class*=toast]', '[class*=Toast]', '[class*=error]', '[class*=Error]', '[data-testid*=error]', '[role=dialog]']) {
        document.querySelectorAll(sel).forEach((e) => parts.push((e.innerText || '').replace(/\s+/g, ' ')));
      }
      parts.push((document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 1500));
      const m = parts
        .join(' | ')
        .match(/[^.|]{0,70}(already\s+(?:in use|used|registered|exists|been used)|in use|has been used|was used|registered|not eligible|invalid\s+(?:phone|number|mobile)|not\s+(?:a )?valid|try another|not supported|too many|limit reached)[^.|]{0,70}/i);
      return m ? m[0].trim().slice(0, 130) : '';
    })
    .catch(() => '');
}

/** Flag the rejected pvadeals number (refund) and clear it so the next tick buys a fresh number. */
async function rejectPvaNumber(ctx, reason) {
  const { settings, log } = ctx;
  if (!ctx.pva) return;
  if (ctx.pva.id) await flagNumber(settings, ctx.pva.id).catch(() => {});
  ctx.pvaRejected = (ctx.pvaRejected || 0) + 1;
  log(`  [phone] number ${ctx.pva.number} rejected by site (${reason || 'already used'}) → flagged/refunded, getting a new number (rejections: ${ctx.pvaRejected})`);
  ctx.pva = undefined;
  ctx.pvaRetryAt = 0;
}

async function fillPhoneNumber(page, ctx) {
  const { settings, profile, log } = ctx;
  if (ctx.pva && (ctx.pvaAttempts || 0) >= 2) {
    await rejectPvaNumber(ctx, 'used twice without verifying');
    ctx.pvaAttempts = 0;
  }
  if (!ctx.pva) {
    ctx.pvaAttempts = 0;
    const active = process.env.CC_NEW_NUMBER ? null : await findActiveNumber(settings);
    if (active) {
      ctx.pva = active;
      log(`  [phone] reusing active number ${active.number} (id ${active.id})`);
    } else {
      log('  [phone] buying number via pvadeals ...');
      try {
        ctx.pva = await purchaseNumber(settings, { state: profile.state || settings.pvadeals.state });
        ctx.pvaRetryAt = 0;
        log(`  [phone] number ${ctx.pva.number} (id ${ctx.pva.id}, $${ctx.pva.raw?.amount})`);
      } catch (e) {
        // out of credits / purchase API paused -> keep polling the balance and retry until a top-up lands
        const txt = String(e.message || '');
        const ra = Number((txt.match(/"retryAfter":\s*(\d+)/) || [])[1] || 0);
        const waitMs = ra > 0 ? Math.min(ra, 20) * 1000 : 8000;
        ctx.pvaRetryAt = Date.now() + waitMs;
        const bal = await pvaBalance(settings).catch(() => null);
        const cr = bal && bal.credits !== undefined ? `$${Number(bal.credits).toFixed(2)}` : '?';
        log(`  [phone] pvadeals purchase failed (${txt.replace(/^PVADeals POST \/v3\/api\/purchase -> /, '').slice(0, 90)}) · credits ${cr} · retrying in ${Math.round(waitMs / 1000)}s (waiting for top-up)`);
        return false;
      }
    }
  }
  const digits = ctx.pva.number.replace(/^\+1/, '');
  // the Verification dialog can be detected while it is still mounting → wait for the phone input before typing
  // (typing into a missing field used to burn Playwright's default 30s timeouts: 76s between 09:15:46 and 09:17:02)
  await page.waitForFunction(() => Boolean(document.querySelector('[role=dialog] input[type=tel][name=phone]')), undefined, { timeout: 8000, polling: 120 }).catch(() => {});
  await fillTelAndCheckbox(page, digits);
  const afterSend = async () => {
    await sleep(1100);
    const err = await phoneRejected(page);
    if (err && PHONE_REJECT_RE.test(err)) {
      await rejectPvaNumber(ctx, err);
      return false;
    }
    ctx.pvaAttempts = (ctx.pvaAttempts || 0) + 1;
    return true;
  };
  // wait for SEND A CODE to become enabled, then click
  if (await clickWhenEnabled(page, /send a code/i, { timeout: 2500 })) return await afterSend();
  // sometimes the controlled input needs a second pass before SEND A CODE enables
  await fillTelAndCheckbox(page, digits);
  if (await clickWhenEnabled(page, /send a code/i, { timeout: 3000 })) return await afterSend();
  // even before sending: the site may already flag the number as invalid/used while typing
  const earlyErr = await phoneRejected(page);
  if (earlyErr && PHONE_REJECT_RE.test(earlyErr)) {
    await rejectPvaNumber(ctx, earlyErr);
    return false;
  }
  const diag = await page.evaluate(() => {
    const d = document.querySelector('[role=dialog]');
    if (!d) return null;
    const b = [...d.querySelectorAll('button')].find((x) => /send a code/i.test(x.innerText || ''));
    return { tel: d.querySelector('input[type=tel]')?.value || '', chk: d.querySelector('input[type=checkbox]')?.checked, disabled: b ? b.disabled : null };
  });
  log(`  [phone] SEND A CODE still disabled (tel="${diag ? diag.tel : '?'}" checkbox=${diag ? diag.chk : '?'}) — will retry next tick`);
  return false;
}

async function fillOtp(page, ctx) {
  const { settings, log } = ctx;
  if (!ctx.pva) {
    // resumed mid-OTP: recover the request this code was sent to
    const rec = (await findActiveNumber(settings)) || (await findRecentNumber(settings));
    if (rec) {
      ctx.pva = rec;
      log(`  [phone] recovered request ${rec.id} (${rec.number}, ${rec.status})`);
    }
  }
  if (!ctx.pva) throw new Error('no pvadeals request to read the code from (state lost)');
  log('  [phone] waiting for SMS code from pvadeals ...');
  let got;
  try {
    got = await waitForCode(settings, ctx.pva.id, { onTick: (t) => log(`  [phone] status ${t.status}`) });
  } catch (e) {
    log(`  [phone] ${e.message} → flagging ${ctx.pva.number} for refund and going back to the phone step`);
    await flagNumber(settings, ctx.pva.id).catch(() => {});
    ctx.pva = undefined;
    await page.evaluate(() => {
      const dlg = document.querySelector('[role=dialog]');
      const b = dlg && ([...dlg.querySelectorAll('button')].find((x) => /HeaderBtnArrow/i.test(x.className || '')) || dlg.querySelector('button'));
      b?.click();
    });
    await sleep(500);
    return false;
  }
  const { pin, message } = got;
  log(`  [phone] got code ${pin} (${String(message).slice(0, 60)})`);
  // the site may reject a reused number right here ("already in use") -> flag/refund + go back for a new one
  const preErr = await phoneRejected(page);
  if (preErr && PHONE_REJECT_RE.test(preErr)) {
    await rejectPvaNumber(ctx, preErr);
    await page.evaluate(() => { const dlg = document.querySelector('[role=dialog]'); const b = dlg && ([...dlg.querySelectorAll('button')].find((x) => /HeaderBtnArrow/i.test(x.className || '')) || dlg.querySelector('button')); b?.click(); }).catch(() => {});
    await sleep(500);
    return false;
  }
  // clear the OTP boxes first (setting the same value again doesn't fire a change -> React never re-renders)
  await page.evaluate(() => {
    const dlg = document.querySelector('[role=dialog]');
    if (!dlg) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    [...dlg.querySelectorAll('input[name^=otp]')].forEach((el) => {
      el.focus();
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  await sleep(220);
  const otpBoxes = page.locator('[role=dialog] input[name^=otp]');
  const otpN = await otpBoxes.count();
  for (let i = 0; i < Math.min(otpN, pin.length); i++) {
    const box = otpBoxes.nth(i);
    await box.click({ timeout: 1500 }).catch(() => {});
    await sleep(90 + Math.floor(Math.random() * 80));
    await page.keyboard.insertText(pin[i]);
    await sleep(120 + Math.floor(Math.random() * 90));
  }
  if (!otpN) {
    await page.evaluate((p) => {
      const dlg = document.querySelector('[role=dialog]');
      if (!dlg) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      [...dlg.querySelectorAll('input[name^=otp]')].forEach((el, i) => {
        el.focus(); setter.call(el, p[i] || '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }, pin);
  }
  await sleep(300);
  if (await clickWhenEnabled(page, /verify/i, { timeout: 8000 })) {
    await sleep(400);
    // wait for the "You're Verified" screen (cheap textContent check) instead of burning ticks on it
    await page
      .waitForFunction(() => {
        const t = (document.body?.textContent || '').slice(0, 4000);
        return /you.?re verified|verification successful/i.test(t) || Boolean(document.querySelector('[data-testid=phone-verified]'));
      }, undefined, { timeout: 4000, polling: 150 })
      .catch(() => {});
    const postErr = await phoneRejected(page);
    if (postErr && PHONE_REJECT_RE.test(postErr)) {
      await rejectPvaNumber(ctx, postErr);
      await page.evaluate(() => { const dlg = document.querySelector('[role=dialog]'); const b = dlg && ([...dlg.querySelectorAll('button')].find((x) => /HeaderBtnArrow/i.test(x.className || '')) || dlg.querySelector('button')); b?.click(); }).catch(() => {});
      await sleep(500);
      return false;
    }
    return true;
  }
  log('  [phone] VERIFY button stayed disabled');
  return false;
}

// ---------------- store / payment ----------------
async function pickStorePackage(page, ctx) {
  const pkg = ctx.settings.store?.packageText || '$99.99';
  const re = new RegExp('^\\' + pkg.replace('.', '\\.'));
  const r = await clickEnabledButton(page, re, { scope: 'body' });
  if (r.ok) return r;
  const all = await clickEnabledButton(page, /\$\d+\.\d\d/, { scope: 'body' });
  ctx.log?.(`  [store] package ${pkg} unavailable (disabled: ${JSON.stringify(r.disabled)}), picked ${all.text}`);
  return all;
}

async function closePaymentFrame(page) {
  const f = page.frames().find((fr) => /securepay/.test(fr.url()));
  if (!f) return false;
  return f
    .evaluate(() => {
      const b = document.querySelector('[data-testid=order-summary-back-btn]');
      if (!b) return false;
      b.click();
      return true;
    })
    .catch(() => false);
}

// ---------------- card purchase (after the goal page is reached) ----------------
const allFrames = (page) => { try { return page.context().pages().flatMap((p) => p.frames()); } catch { return page.frames(); } };
const payFrame = (page, part) => allFrames(page).find((f) => f.url().includes(part)) || null;
/** SecurePay frame whose CURRENT body text matches `must` (picks the active one when the SPA keeps stale frames around). */
async function payFrameBy(page, part, must) {
  for (const f of allFrames(page)) {
    if (!f.url().includes(part)) continue;
    const t = await f.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (!must || must.test(t)) return f;
  }
  return null;
}

/** Is the payments iframe still mounted & visible on the main page? (it disappears when the site closes the modal itself) */
async function paymentsModalState(page) {
  return page
    .evaluate(() => {
      const f = document.querySelector('iframe[data-testid=payments-iframe]');
      if (!f) return { present: false, visible: false };
      const r = f.getBoundingClientRect();
      const st = getComputedStyle(f);
      const visible = r.width > 60 && r.height > 60 && st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || 1) > 0.05;
      return { present: true, visible, src: (f.getAttribute('src') || '').slice(0, 80) };
    })
    .catch(() => ({ present: false, visible: false, err: 'eval' }));
}

/**
 * The payment modal closed itself before the purchase was pressed (the iframe is removed from the lobby page).
 * Nothing was submitted, so reopen it the human way: BUY → the goal package → wait for the securepay iframe.
 */
async function reopenPaymentModal(page, ctx, log) {
  try {
    const buy = await jsClick(page, '[data-testid=lobby-open-store-btn]');
    log(`  [card] payment modal closed itself — reopening it (BUY ${JSON.stringify(buy)} → package)`);
    await sleep(900 + Math.floor(Math.random() * 400));
    const r = await pickStorePackage(page, ctx);
    log(`  [card] reopen: picked ${r?.text || '?'}`);
    for (let i = 0; i < 80; i++) {
      const ms = await paymentsModalState(page);
      if (ms.present && ms.visible && payFrame(page, '/securepay')) {
        log('  [card] reopen: payment modal is back');
        return true;
      }
      await sleep(500);
    }
    log('  [card] reopen: payment iframe did not come back');
    return false;
  } catch (e) {
    log('  [card] reopen error: ' + e.message);
    return false;
  }
}

export const CAP_ROOT = path.resolve(process.cwd(), 'captures');

/** Standby evidence capture: dumps screenshot + frame HTML + body text + payment network log for a card event. */
async function captureCardEvent(page, label, info = {}) {
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(CAP_ROOT, `card-${label}-${ts}`);
    fs.mkdirSync(dir, { recursive: true });
    const frames = [];
    for (const f of allFrames(page)) {
      if (!/securepay|crowncoinscasino/.test(f.url())) continue;
      let text = '', html = '';
      try { text = await f.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 4000)); } catch {}
      try { html = (await f.content()).slice(0, 250000); } catch {}
      const n = frames.length + 1;
      const tag = /securepay/.test(f.url()) ? `securepay-${n}` : `frame-${n}`;
      try { if (html) fs.writeFileSync(path.join(dir, `${tag}.html`), html); } catch {}
      try { const s = await f.locator('body').screenshot({ timeout: 2500 }); fs.writeFileSync(path.join(dir, `${tag}.png`), s); } catch {}
      frames.push({ url: f.url(), text: text.slice(0, 1500) });
    }
    try { fs.writeFileSync(path.join(dir, 'page.png'), await page.screenshot({ timeout: 4000 })); } catch {}
    // small, actionable DOM dump of the dialog/overlay on top (the full frame HTML is truncated at 250 KB, so the
    // modal markup was often missing) → lets us write a precise handler for unknown pop-ups later
    try {
      const dlgHtml = await page
        .evaluate(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 40 && r.height > 40 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0'; };
          const z = (el) => { let m = 0; for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const v = parseInt(getComputedStyle(e).zIndex, 10); if (!isNaN(v)) m = Math.max(m, v); } return m; };
          const cands = [...document.querySelectorAll('[role=dialog], .eventTriggerWrapper, [class*=Modal i], [class*=modal i]')].filter(vis).sort((a, b) => z(b) - z(a));
          const top = cands[0];
          return top ? (top.outerHTML || '').slice(0, 60000) : '';
        })
        .catch(() => '');
      if (dlgHtml) fs.writeFileSync(path.join(dir, 'dialog.html'), dlgHtml);
    } catch {}
    const meta = { ts: new Date().toISOString(), label, url: page.url(), ...info, frames };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    fs.appendFileSync(path.join(CAP_ROOT, 'card-events.jsonl'), JSON.stringify({ ts: meta.ts, label, card: info.card, ok: info.ok, reason: info.reason, url: meta.url, dir: path.basename(dir), net: Array.isArray(info.net) ? info.net.slice(-25) : undefined }) + '\n');
    console.log(`  [capture] ${label} → ${dir}`);
    return dir;
  } catch (e) { console.log('  [capture] failed: ' + e.message); return null; }
}

export const cardLine = (c) => [c.number, c.exp, c.cvv, c.street || '', c.city || '', c.state || '', c.zip || ''].join('|');

/** Save every attempted card to card-results/ (worked.txt / failed.txt + per-card files in worked/ and failed/). */
function recordCardResult(card, ok, info = {}) {
  try {
    const root = path.resolve(process.cwd(), 'card-results');
    const kind = ok ? 'worked' : 'failed';
    fs.mkdirSync(path.join(root, kind), { recursive: true });
    const ts = new Date().toISOString();
    const line = `${ts} | ${cardLine(card)} | ${info.reason || (ok ? 'success' : 'declined')} | ${info.email || ''}`;
    fs.appendFileSync(path.join(root, `${kind}.txt`), line + '\n');
    const fname = `${ts.replace(/[:.]/g, '-')}-${String(card.number).slice(-4)}.txt`;
    fs.writeFileSync(path.join(root, kind, fname), line + '\n' + (info.meta ? JSON.stringify(info.meta, null, 2) + '\n' : ''));
  } catch (e) { console.log('  [card] result file error: ' + e.message); }
}

/** Track how much SC this account topped up (Δ SC of each successful purchase). Logged for the GUI SC display. */
function recordTopup(ctx, scAfter, log) {
  const before = Number(ctx.scBalance);
  if (!Number.isFinite(before) || !Number.isFinite(Number(scAfter))) return;
  const delta = Number(scAfter) - before;
  if (delta <= 0) return;
  ctx.topupSC = (Number(ctx.topupSC) || 0) + delta;
  log(`  [topup] +${delta.toFixed(2)} SC — total topped up ${Number(ctx.topupSC).toFixed(2)} SC`);
}

/** After a successful purchase: queue the next $99.99 rebuy 5 min out (backend worker owns the timer + firing). */
export const PENDING_WINDOW_MS = 15 * 60 * 1000;   // an unresolved $99.99 intent blocks a new submission for this long
const TOPUP_JUMP_MIN = 50;                        // SC jump that proves a $99.99 package settled (105 SC)

/** Durable payment-intent record: ONE submission = one identity, reused for reconciliation across retries. */
export function newPaymentIntent(card, ctx) {
  const n = (Number(ctx.payment?.attempts) || 0) + 1;
  return {
    id: `${Date.now().toString(36)}-${String(card.number).slice(-4)}-${n}`,
    email: ctx.profile?.email || null,
    cardLast4: String(card.number).slice(-4),
    amount: '99.99',
    attempts: n,
    submittedAt: new Date().toISOString(),
    scBefore: ctx.scBalance ?? null,
    status: 'submitting',
  };
}

/** An unresolved intent that is still inside its settle window → do NOT submit another purchase. */
export function unresolvedIntent(ctx) {
  const p = ctx.payment;
  if (!p || !['submitting', 'pending', 'unknown'].includes(p.status)) return null;
  const t = Date.parse(p.submittedAt || '') || 0;
  if (!t || Date.now() - t > PENDING_WINDOW_MS) return null;
  return p;
}

/**
 * Reconcile an unresolved intent against the wallet instead of re-submitting: a +50 SC jump means the
 * pending $99.99 purchase settled (the site credits the wallet when the issuer approves it).
 */
async function reconcilePendingIntent(page, ctx, log) {
  const p = ctx.payment;
  const base = Number(p.scBefore ?? NaN);
  const age = Math.round((Date.now() - (Date.parse(p.submittedAt || '') || Date.now())) / 1000);
  log(`  [pay] unresolved intent ${p.id} (${p.status}, card •••• ${p.cardLast4}, ${age}s old) — reconciling before any new submission`);
  for (let i = 0; i < 20; i++) {
    const sc = await readScBalance(page);
    if (Number.isFinite(base) && sc !== null && Number(sc) >= base + TOPUP_JUMP_MIN) {
      log(`  [pay] intent ${p.id} SETTLED — SC ${base.toFixed(2)} → ${Number(sc).toFixed(2)}`);
      return { outcome: 'settled', sc: Number(sc) };
    }
    await sleep(2500);
  }
  return { outcome: 'still-pending' };
}

async function scheduleNextRebuy(ctx, card, log, page) {
  try {
    const cfg = rebuyConfig();
    const email = ctx.profile?.email || ctx.email;
    if (!cfg.enabled || !email) return;
    const q = scheduleRebuy(email, { cardNumber: card?.number });
    if (q) {
      log(`  [rebuy] next $99.99 purchase queued in ${Math.round(q.delaySeconds)}s — backend worker will fire it (card consumed, rotation advanced)`);
      // live countdown in the browser banner (ticks in-page, no CDP traffic): "next $99.99 purchase in 4:58"
      if (page) {
        const amt = '$' + String(ctx.settings?.store?.goalAmount || '99.99');
        const total = Math.round(Number(q.delaySeconds || 0) * 1000);
        const until = Math.round(Number(q.fireAt) * 1000) || Date.now() + total;
        await setHud(page, 'wait', `next ${amt} purchase`, { until, total }).catch(() => {});   // awaited: the caller exits right after
      }
    }
  } catch (e) { log('  [rebuy] queue failed: ' + String(e.message || e).slice(0, 120)); }
}

export async function purchaseWithCards(page, ctx, cards) {
  const log = ctx.log || console.log;
  const mask = (c) => '•••• ' + String(c.number).slice(-4);
  const attempts = [];
  let stuckFlag = false;
  const payFails = [];
  const onPayFail = (r) => {
    const u = r.url();
    const errTxt = ((r.failure() && r.failure().errorText) || 'failed').replace('net::', '');
    if (/ERR_ABORTED/i.test(errTxt)) return;   // navigation cancels — not a proxy failure (don't interrupt loading)
    if (/(js|rs)\.pay\.com|tokenex|safecharge|paysafe/i.test(u)) payFails.push({ t: Date.now(), u: u.replace(/^https?:\/\/[^/]+/, '').slice(0, 60), e: errTxt });
  };
  page.on('requestfailed', onPayFail);

  CARDS: for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    log(`  [card] ${i + 1}/${cards.length} → ${mask(card)} exp ${card.exp}`);
    // a card gets one more try if the payment modal closed itself before the purchase was pressed
    for (let cardTry = 1; cardTry <= 2; cardTry++) {
    if (cardTry > 1) log(`  [card] retry #${cardTry - 1} with the SAME card •••• ${String(card.number).slice(-4)}`);

    payFails.length = 0;
    await wakePage(page, log);
    if (page.frames().some((f) => /\/jackpot/i.test(f.url()))) await dismissJackpotPopup(page, log);
    await dismissOverlayIframe(page, log);
    // make sure the payment modal is actually on screen (visible iframe), not an off-DOM/hidden loader
    let payVisible = false;
    for (let i = 0; i < 16 && !payVisible; i++) {
      payVisible = await page
        .evaluate(() => {
          const f = document.querySelector('iframe[data-testid=payments-iframe]');
          if (!f) return false;
          const r = f.getBoundingClientRect();
          const st = getComputedStyle(f);
          return r.width > 60 && r.height > 60 && st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || 1) > 0.05;
        })
        .catch(() => false);
      if (!payVisible) await sleep(500);
    }
    log(`  [card] payment modal visible: ${payVisible}`);
    const balBefore = await page.evaluate(() => { const t = document.querySelector('[data-testid=lobby-balance-bar]')?.innerText || document.body.innerText.slice(0, 200); const m = t.replace(/,/g, '').match(/CC\s*([0-9]{4,})/); return m ? Number(m[1]) : null; }).catch(() => null);
    let savedPaid = false;
    ctx.__ccClicks = 0;   // Credit Card click attempts for THIS payment attempt (cap loop, see nav loop)
    let savedCardClicked = false;
    // 1) navigate to the card form: content-driven across all pages/frames
    let form = null;
    let lastCardClick = 0;
    let didReload = 0;
    let sumFirstSeen = 0;
    let sawEmptySummary = false;
    const fsum = () => allFrames(page).map((f) => { try { const u = new URL(f.url()); return (u.pathname + u.search).slice(0, 60); } catch { return f.url().slice(0, 40); } }).filter((u) => u.length > 1 && !/^\/?(chrome|about|new-tab|blank)/.test(u)).join(' | ');
    log(`  [card] frames: ${fsum() || '(none)'}`);
    const isForm = (f) => f.evaluate(() => Boolean(document.querySelector('#cardNumber, input[autocomplete=cc-number], input[name*=cardNumber i], input[id*=cardNumber i]'))).catch(() => false);
    const reloadPayFrame = () => page.evaluate(() => { const f = document.querySelector('iframe[data-testid=payments-iframe]'); if (f) { const s = f.src; f.src = 'about:blank'; setTimeout(() => { f.src = s; }, 250); } }).catch(() => {});
    for (let step = 0; step < 480 && !form; step++) {
      let failF = null, sumF = null, other = null;
      for (const f of allFrames(page)) {
        if (!/securepay|crowncoinscasino/.test(f.url())) continue;
        // warm/game/recaptcha frames never hold the payment UI — probing them each step cost ~2-4s per loop.
        // NB: the securepay iframe itself carries ?platform=WEB&paymentEmitterPlatform=WEB… → NEVER skip securepay!
        if (/warm=1|recaptcha|minigames/i.test(f.url())) continue;
        if (/platform=WEB/i.test(f.url()) && !/securepay/i.test(f.url())) continue;
        // ONE round-trip per frame instead of 3-4 separate evaluates
        const p = await f
          .evaluate(() => {
            const q = (s) => document.querySelector(s);
            const numSel = '#cardNumber, input[autocomplete=cc-number], input[name*=cardNumber i], input[id*=cardNumber i]';
            const cvvSel = '#cvv, input[placeholder*=CVV i], input[name*=cvv i]';
            return {
              isForm: Boolean(q(numSel)),
              hasBtn: Boolean(q('[data-testid=payment-method-credit-card]')),
              hasFields: Boolean(q(numSel + ', ' + cvvSel)),
              text: (document.body?.innerText || '').slice(0, 400),
            };
          })
          .catch(() => null);
        if (!p) continue;
        if (p.isForm) { form = f; break; }
        if (/could not be completed|oops!/i.test(p.text)) failF = f;
        else if (/order summary/i.test(p.text) || p.hasBtn) sumF = f;
        else if (/card details|complete purchase/i.test(p.text)) other = { f, t: p.text };
        else if (/pay-com-card/.test(f.url()) && p.hasFields) other = { f, t: p.text };
      }
      if (form) break;
      if (await mainPaid(page, balBefore)) { savedPaid = true; break; }
      if (other) {
        form = other.f;
        log(`  [card] nav: found card page by text/url (${other.f.url().slice(0, 70)})`);
        break;
      }
      if (failF) {
        log('  [card] nav: failure page → clicking TRY AGAIN');
        await failF.evaluate(() => {
          const b = document.querySelector('[data-testid=try-again-after-purchase-failed]') || [...document.querySelectorAll('button,a')].find((x) => /try again/i.test(x.innerText || ''));
          b && b.click();
        }).catch(() => {});
        await sleep(900);
        continue;
      }
      if (sumF) {
        if (!sumFirstSeen) sumFirstSeen = Date.now();
        if (step === 1) await wakePage(page, log);   // make sure the window is visible/unthrottled while the options render
        const btns = await sumF
          .evaluate(() => {
            const out = [];
            for (const b of document.querySelectorAll('[data-testid=payment-method-credit-card],button,[role=button],label')) {
              const t = ((b.innerText || b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim();
              const isCardBtn = b.getAttribute('data-testid') === 'payment-method-credit-card' || /credit card|debit|pay with|••••|saved/i.test(t);
              if (!isCardBtn) continue;
              out.push({ tag: b.tagName, id: b.getAttribute('data-testid') || '', txt: t.slice(0, 50), saved: /pay with|••••|saved/i.test(t) });
            }
            const sw = document.querySelector('[data-testid$="-switch-card-btn"], [data-testid*=switch-card]');
            const seen = new Set();
            const uniq = out.filter((b) => { const k = b.id + b.txt; if (seen.has(k)) return false; seen.add(k); return true; });
            if (sw) uniq.forEach((b) => { b.hasSwitch = true; });
            return uniq.slice(0, 4);
          })
          .catch(() => []);
        if (!btns.length) {
          sawEmptySummary = true;
          const waited = Date.now() - sumFirstSeen;
          const sdk = await sumF.evaluate(() => {
            const res = performance.getEntriesByType('resource').map((r) => r.name);
            const want = ['js.pay.com', 'rs.pay.com', 'tokenex', 'safecharge', 'paysafe'];
            return { missing: want.filter((w) => !res.some((n) => n.includes(w))) };
          }).catch(() => ({ missing: [] }));
          if (step === 2 && sdk.missing && sdk.missing.length) log(`  [card] payment SDK resources missing: ${sdk.missing.join(', ')}`);
          // is a loading icon / spinner / skeleton still on screen? -> then just let it load (no intervention)
          const loading = await sumF
            .evaluate(() => {
              const l = document.querySelector('[class*=loader],[class*=Loader],[class*=spinner],[class*=Spinner],[class*=loading],[class*=Loading],[class*=skeleton],[class*=Skeleton],[role=progressbar]');
              if (l) { const r = l.getBoundingClientRect(); if (r.width > 2 && r.height > 2) return true; }
              if (document.readyState !== 'complete') return true;
              return false;
            })
            .catch(() => false);
          const payFail = payFails.length > 0;
          if (payFails.length >= 3 && waited > 7000) {
            log(`  [card] payment hosts keep failing (${payFails.length} SOCKS errors in ${Math.round(waited / 1000)}s) — giving up early so the GUI can switch proxy`);
            break;
          }
          if (payFail && step % 5 === 0) {
            const lf = payFails[payFails.length - 1];
            log(`  [card] payment host request failed (${lf.u} ${lf.e}) — waiting for it to retry (no reload yet)`);
          }
          if (loading) {
            if (step % 10 === 0) log(`  [card] payment options loading… (spinner visible, ${Math.round(waited / 1000)}s) — waiting`);
            if (waited < 75000) { await sleep(700); continue; }
            log('  [card] spinner still visible after 75s — continuing to wait patiently');
          }
          // no spinner: patient wait; only reload if the SDK/payment requests really failed and we've waited long
          const restart = didReload < 2;
          if (!loading && (sdk.missing.length || payFail) && waited > 10000 && restart) {
            didReload++;
            log(`  [card] payment SDK/requests failed (${sdk.missing.join(', ') || payFails[payFails.length - 1].u}) — gentle reload AFTER 10s (try ${didReload}/2)`);
            payFails.length = 0;
            await reloadPayFrame();
            await sleep(2500);
            sumFirstSeen = Date.now();
            continue;
          }
          if (!loading && waited > 18000 && didReload < 2) {
            didReload++;
            log(`  [card] payment options not rendered after 18s (nothing loading) — refresh try ${didReload}/2`);
            await reloadPayFrame();
            await sleep(2500);
            sumFirstSeen = Date.now();
            continue;
          }
          if (!loading && waited > 30000 && didReload >= 2) {
            log('  [card] payment options still not shown after reloads — leaving it to the stuck handler');
            break;
          }
          if (step % 20 === 0) log(`  [card] waiting for payment options to load… (${Math.round(waited / 1000)}s)`);
          await sleep(250);
          continue;
        }
        if (Date.now() - lastCardClick < 4500) { await sleep(400); continue; }
        if (await coverVisible(page)) await clearPackReveal(page, log);           // pack-reveal cover would swallow the Credit Card click
        if (!lastCardClick) await sleep(700 + Math.floor(Math.random() * 500));   // human "reading the total" pause
        if (ctx.forceNewCard) {
          const sw = sumF.locator('[data-testid$="-switch-card-btn"], [data-testid*=switch-card]').first();
          if (await sw.count().catch(() => 0)) {
            await humanClick(page, sw, { settle: 200 }).catch(() => {});
            log('  [card] forceNewCard — clicked Switch card to enter card details instead');
            ctx.forceNewCard = false;
            ctx.persist?.(ctx);
            await sleep(1500);
            continue;
          }
        }
        const savedBtn = btns.find((b) => b.saved);
        if (savedBtn) {
          const l4 = (savedBtn.txt.match(/(\d{4})(?!.*\d{4})/) || [])[1] || '';
          log(`  [card] SAVED CARD found on order-summary (${savedBtn.txt}${l4 ? ' •••• ' + l4 : ''}) → clicking saved card to pay`);
          savedCardClicked = true;
        } else {
          log(`  [card] nav: order-summary buttons=${JSON.stringify(btns).slice(0, 220)} → clicking Credit Card`);
        }
        lastCardClick = Date.now();
        // cap the Credit Card re-clicks: if the form never loads the old loop re-clicked every 4.5s for minutes
        ctx.__ccClicks = (ctx.__ccClicks || 0) + 1;
        if (ctx.__ccClicks > 8) {
          log(`  [card] Credit Card clicked ${ctx.__ccClicks}× with no card form → giving up on this payment attempt`);
          break;
        }
        if (ctx.__ccClicks >= 3 && ctx.__ccClicks % 2 === 1) {
          didReload++;
          log(`  [card] Credit Card clicked ${ctx.__ccClicks}× without a form → reloading the payment frame`);
          await reloadPayFrame();
          await sleep(2500);
        }
        let clicked = false;
        const sel = '[data-testid=payment-method-credit-card]';
        try { if (await sumF.locator(sel).count()) { clicked = await humanClick(page, sumF.locator(sel).first(), { settle: 60 }); log('  [card] nav: clicked Credit Card with human mouse: ' + clicked); } } catch (e) { log('  [card] nav: human click failed: ' + e.message.split('\n')[0]); }
        if (!clicked) {
          try { const loc = sumF.locator('button', { hasText: /credit card/i }).first(); if (await loc.count()) { await loc.click({ timeout: 3000 }); clicked = true; log('  [card] nav: clicked via button text'); } } catch (e) { log('  [card] nav: text click failed: ' + e.message.split('\n')[0]); }
        }
        if (!clicked) {
          clicked = await sumF.evaluate(() => { const b = document.querySelector('[data-testid=payment-method-credit-card]') || [...document.querySelectorAll('button,[role=button],label')].find((x) => /credit card/i.test(x.innerText || x.textContent || '')); if (!b) return false; b.click(); return true; }).catch(() => false);
          log('  [card] nav: clicked via js=' + clicked);
        }
        await sleep(650);
        continue;
      }
      if (step === 8 || step === 16 || step === 26 || (step > 26 && step % 40 === 0)) log(`  [card] nav: waiting for payment frame… ${fsum() || '(none)'}`);
      await sleep(200);
    }
    { const pr = page.__ccPayRoute; if (pr) log(`  [payroute] sdk cache=${pr.hits} fetched=${pr.fetched} retried=${pr.retried} failed=${pr.failed}`); }
    if (savedPaid) {
      log(`  [card] SAVED CARD purchase succeeded → ${mask(card)}`);
      await setHud(page, 'success', `saved card paid — window stays open`);
      const scAfterS = await readScBalance(page);
      if (scAfterS !== null) {
        recordTopup(ctx, scAfterS, log);
        ctx.scBalance = scAfterS;
        log(`  [sc] balance ${scAfterS.toFixed(2)} SC after purchase`);
      }
      attempts.push({ card: mask(card), ok: true });
      recordCardResult(card, true, { email: ctx.profile?.email, reason: 'success (saved card)' });
      ctx.cardsPaid = true;
      ctx.card = card;   // 1 card per account: remember it → rebuys reuse this exact card
      // the wallet already shows the purchase → any unresolved intent is settled by this payment
      if (ctx.payment && ['submitting', 'pending', 'unknown'].includes(ctx.payment.status)) {
        ctx.payment = { ...ctx.payment, status: 'succeeded', reconciled: true, resolvedAt: new Date().toISOString() };
      }
      ctx.persist?.(ctx);
      await scheduleNextRebuy(ctx, card, log, page);
      if (ctx.streamer) await streamerBlurPayment(page, false);
      return { ok: true, attempts };
    }
    if (!form) {
      const reason = sawEmptySummary ? 'payment methods not loaded' : 'no card form';
      log(`  [card] card form not reachable (${reason})`);
      await captureCardEvent(page, 'no-form', { card: mask(card), ok: false, reason });
      recordCardResult(card, false, { email: ctx.profile?.email, reason });
      attempts.push({ card: mask(card), ok: false, reason });
      stuckFlag = true;
      continue CARDS;
    }

    if (ctx.streamer) await streamerBlurPayment(page, true);   // streamer mode: blur the card form while entering
    // 2) fill the card form (cardholder name comes from the Details box)
    const holder = (card.name || `${ctx.profile.firstName || ''} ${ctx.profile.lastName || ''}`.trim() || 'John Doe');
    // wait until the payment form is fully loaded & interactive — touch nothing while it loads
    let formReady = false;
    let formMissing = [];
    for (let i = 0; i < 48 && !formReady; i++) {
      const st = await form
        .evaluate((saved) => {
          // usable = visible + enabled; a prefilled readOnly field (saved card) is usable because we do not overwrite it
          const usable = (el) => Boolean(el && el.offsetParent !== null && !el.disabled && !(el.readOnly && !el.value && !saved));
          const num = document.querySelector('#cardNumber');
          if (num) {
            const need = ['#cardholderName', '#expiry', '#cvv'].map((s) => document.querySelector(s)).filter(Boolean);
            const missing = [];
            if (!usable(num)) missing.push('#cardNumber');
            for (const el of need) if (!usable(el)) missing.push('#' + (el.id || el.name || 'field'));
            return { ok: missing.length === 0, missing };
          }
          const cvv = document.querySelector('#cvv, [data-testid*=cvv i],input[placeholder*=CVV i],input[name*=cvv i]');
          return { ok: usable(cvv), missing: usable(cvv) ? [] : ['#cvv'] };
        }, savedCardClicked)
        .catch(() => ({ ok: false, missing: ['frame'] }));
      formReady = Boolean(st && st.ok);
      formMissing = (st && st.missing) || [];
      if (!formReady) await sleep(250);
    }
    await sleep(650 + Math.floor(Math.random() * 250));   // let the card-form animation settle
    log(`  [card] payment form loaded${formReady ? '' : ` (fields not ready: ${formMissing.join(', ') || '?'})`} — entering details carefully`);
    await setHud(page, 'active', `card •••• ${String(card.number).slice(-4)} — entering details…`);

    // human-paced paste into each card field that is actually present (a saved-card form may only ask for CVV)
    const fillIf = async (sel, val, settle) => {
      const l = form.locator(sel).first();
      if (await l.count().catch(() => 0)) await humanPaste(page, l, val, { settle });
    };
    if (savedCardClicked) {
      // saved card is already prefilled & masked ("414740** **** 37") — do NOT overwrite it; only fill CVV if the form asks
      log('  [card] saved-card form — keeping prefilled card, pressing COMPLETE PURCHASE directly');
      await fillIf('#cvv', card.cvv, 320);
    } else {
      await fillIf('#cardNumber', card.number, 180);
      await fillIf('#cardholderName', holder, 160);
      await fillIf('#expiry', card.exp, 200);
      await fillIf('#cvv', card.cvv, 220);
    }
    await sleep(250 + Math.floor(Math.random() * 150));
    // tick "Remember my card details." (#saveCard)
    const saveBox = form.locator('#saveCard');
    if (await saveBox.count().catch(() => 0)) {
      if (!(await saveBox.first().isChecked().catch(() => false))) {
        await humanClick(page, saveBox.first(), { settle: 120 });
        if (!(await saveBox.first().isChecked().catch(() => false))) {
          await saveBox.first().check({ force: true, timeout: 2500 }).catch(async () => {
            await form.evaluate(() => { const c = document.querySelector('#saveCard'); if (c && !c.checked) c.click(); }).catch(() => {});
          });
        }
      }
      const nowChecked = await saveBox.first().isChecked().catch(() => false);
      log(`  [card] save payment method: ${nowChecked ? 'checked' : 'NOT checked'}`);
    } else {
      log('  [card] save payment method checkbox (#saveCard) not found');
    }
    // settle: the button-ready poll below already waits for the form to validate, so no long fixed sleep here
    await sleep(350 + Math.floor(Math.random() * 200));
    log('  [card] details filled — pressing COMPLETE PURCHASE');
    await setHud(page, 'active', `card •••• ${String(card.number).slice(-4)} — pressing COMPLETE PURCHASE`);


    // 3) PRESS COMPLETE PURCHASE — once, then watch the network:
    //    the first press may only run the card-bin check (/v2/payment/check-card-bin).
    //    only if that is ALL it did (no purchase init) do we press exactly one more time, then never again.
    const net = [];
    const netLog = [];
    let sawSuccessAsset = false;
    let sawPendingAuth = false;
    const onResp = (r) => {
      const u = r.url();
      if (/PurchaseSuccessDialog/i.test(u)) sawSuccessAsset = true;
      if (/\/v2\/payment\/(check-card-bin|init-generic-purchase|transaction-status|generic-purchase)|\/securepay\/|purchase/i.test(u)) {
        const e = { url: u.replace(/^(https?:\/\/[^/]+)/, '').slice(0, 160), status: r.status() };
        netLog.push(e);
        r.text()
          .then((t) => {
            const m = t.match(/"(?:status|success|error|message|code)"\s*:\s*"?[^",}]{0,60}/gi);
            if (m) e.body = m.slice(0, 4).join(' | ').slice(0, 220);
            if (/"status"\s*:\s*"(pendingAuth|pending|enqueued)"/i.test(t)) sawPendingAuth = true;
          })
          .catch(() => {});
      }
      if (/\/v2\/payment\/check-card-bin/i.test(u)) net.push('bin');
      else if (/init-generic-purchase/i.test(u)) net.push('init');
      else if (/transaction-status/i.test(u)) net.push('status');
    };
    page.on('response', onResp);
    const payBtnState = () =>
      form
        .evaluate(() => {
          const b = [...document.querySelectorAll('button')].find((x) => /complete purchase/i.test(x.innerText || x.textContent || ''));
          if (!b) return 'absent';
          if (b.offsetParent === null) return 'hidden';
          return b.disabled ? 'disabled' : 'ready';
        })
        .catch(() => 'detached');
    const payBtn = form.locator('button', { hasText: /complete purchase/i }).first();
    const clickPay = async () => {
      if (await payBtn.count().catch(() => 0)) {
        const ok = await humanClick(page, payBtn, { settle: 80 });
        if (ok) return true;
      }
      return form.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /complete purchase/i.test(x.innerText || x.textContent || '')); if (!b || b.disabled) return false; b.click(); return true; }).catch(() => false);
    };
    // (balBefore was read before the order-summary navigation, for the success check)

    let btnState = 'absent';
    for (let i = 0; i < 48 && btnState !== 'ready'; i++) {
      btnState = await payBtnState();
      if (btnState === 'absent' || btnState === 'detached' || btnState === 'hidden') {
        // no button at all → is the payment modal still on screen? if it closed itself there is nothing to press
        const ms = await paymentsModalState(page);
        if (!ms.present || !ms.visible) break;
      }
      if (btnState !== 'ready') await sleep(250);
    }
    const pressStart = Date.now();
    const pressed1 = btnState === 'ready' ? await clickPay() : false;
    // durable intent — written BEFORE the press so a crash/timeout can never blind-resubmit the same $99.99
    if (btnState === 'ready') {
      ctx.payment = newPaymentIntent(card, ctx);
      ctx.persist?.(ctx);
    }
    let sawInit = false;
    for (let i = 0; i < 30 && pressed1 && !sawInit; i++) {
      await sleep(100);
      if (net.includes('init') || net.includes('status')) sawInit = true;
    }
    if (pressed1 && net.includes('bin') && !sawInit) {
      // first press was only the card-bin check → press the actual purchase ONCE more
      await sleep(450);
      log('  [card] bin check done → pressing COMPLETE PURCHASE (final press)');
      await clickPay();
    } else if (!pressed1) {
      const ms = await paymentsModalState(page);
      const modalGone = !ms.present || !ms.visible;
      const reason = modalGone ? 'modal-closed' : 'no button';
      log(`  [card] COMPLETE PURCHASE not pressed (button=${btnState}, modal=${JSON.stringify(ms)}) → ${reason}`);
      page.off('response', onResp);
      // never pressed → nothing was submitted → do not leave an unresolved intent behind
      if (ctx.payment && ctx.payment.status === 'submitting') {
        ctx.payment = { ...ctx.payment, status: 'aborted', reason: modalGone ? 'modal-closed' : 'no button', resolvedAt: new Date().toISOString() };
        ctx.persist?.(ctx);
      }
      if (modalGone && cardTry < 2) {
        // nothing was submitted and the modal vanished → reopen it and try the SAME card again (no charge was made)
        if (await reopenPaymentModal(page, ctx, log)) continue;
        log('  [card] modal could not be reopened — falling through to a technical failure');
      }
      await captureCardEvent(page, modalGone ? 'modal-closed' : 'no-button', { card: mask(card), ok: false, reason, button: btnState, modal: ms, net: netLog });
      recordCardResult(card, false, { email: ctx.profile?.email, reason, meta: { net: netLog, button: btnState, modal: ms } });
      attempts.push({ card: mask(card), ok: false, reason });
      if (ctx.streamer) await streamerBlurPayment(page, false);
      continue CARDS;
    }

    // 4) wait for the result — NO clicks, NO navigation, just watch the payment animation / frames resolve
    log('  [card] submitted — waiting for the payment to resolve (hands off)');
    await setHud(page, 'active', `card •••• ${String(card.number).slice(-4)} — waiting for payment result…`);
    let result = null;
    // pendingAuth / enqueued (3DS/issuer review): the site shows a loader and can take much longer than 45s → wait up to 90s
    for (let t = 0; t < 450 && !result; t++) {
      await sleep(200);
      if (sawPendingAuth && t === 90) log('  [card] pendingAuth — transaction pending approval, waiting for it to settle…');
      if ((sawPendingAuth || t > 150) && t % 30 === 0 && ctx.scBalance != null) {
        const scNow = await readScBalance(page);
        if (scNow !== null && Number(scNow) >= Number(ctx.scBalance) + 50) {
          result = { ok: true, how: `balance jump ${Number(ctx.scBalance).toFixed(2)} → ${Number(scNow).toFixed(2)} (pending settled)` };
          break;
        }
      }
      const fail = await payFrameBy(page, '/failure', /could not be completed|oops/i);
      if (fail) {
        const ft = await fail.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ')).catch(() => '');
        if (/verification code|incorrect/i.test(ft) && savedCardClicked) {
          result = { ok: false, reason: 'verification-code', forceNewCard: true };
          break;
        }
        result = { ok: false, reason: 'retryable-failure' };
        break;
      }
      if (payFrame(page, '/success')) { result = { ok: true }; break; }
      if (sawSuccessAsset) { result = { ok: true, how: 'PurchaseSuccessDialog asset' }; break; }
      // main-app success dialog (canvas/Rive) + balance jump — the site shows the success popup in the main window
      const mainState = await page
        .evaluate(() => {
          const res = performance.getEntriesByType('resource').some((r) => /PurchaseSuccessDialog/i.test(r.name));
          const dlgOpen = document.body.getAttribute('data-dialog') === 'true';
          const m = (document.body.innerText || '').replace(/,/g, '').match(/CC\s*([0-9]{4,})/);
          return { res, dlgOpen, bal: m ? Number(m[1]) : null };
        })
        .catch(() => null);
      if (mainState) {
        if (mainState.res) { sawSuccessAsset = true; result = { ok: true, how: 'PurchaseSuccessDialog resource' }; break; }
        if (mainState.dlgOpen && balBefore !== null && mainState.bal !== null && mainState.bal > balBefore) {
          result = { ok: true, how: `main dialog + balance ${balBefore} → ${mainState.bal}` };
          break;
        }
      }
      for (const fr of allFrames(page).filter((f) => /securepay/.test(f.url()))) {
        const txt = await fr.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 260)).catch(() => '');
        if (/thank you|purchase.*success|payment successful|success!/i.test(txt)) { result = { ok: true }; break; }
        if (/could not be completed|oops/i.test(txt)) { result = { ok: false, reason: 'oops' }; break; }
      }
    }
    page.off('response', onResp);

    if (result && result.ok) {
      await captureCardEvent(page, 'success', { card: mask(card), ok: true, presses: netLog ? (net.includes('bin') && net.includes('init') ? 2 : 1) : 1, net: netLog });
      attempts.push({ card: mask(card), ok: true });
      ctx.event?.('purchase', { ok: true, cardLast4: String(card.number).slice(-4), reason: result.how || 'success', ms: Date.now() - pressStart });
      log(`  [card] SUCCESS → ${mask(card)}${result.how ? ' (' + result.how + ')' : ''}`);
      await setHud(page, 'success', `card •••• ${String(card.number).slice(-4)} paid — window stays open`);
      const scAfterLive = await readScBalance(page);
      const scAfter = scAfterLive !== null ? scAfterLive : (ctx.scBalance ?? null);
      if (scAfterLive !== null) {
        recordTopup(ctx, scAfterLive, log);
        ctx.scBalance = scAfterLive;
        log(`[sc] balance ${scAfterLive.toFixed(2)} SC after purchase`);
      }
      recordCardResult(card, true, { email: ctx.profile?.email, reason: 'success', meta: { presses: net.includes('bin') && net.includes('init') ? 2 : 1, net: netLog } });
      ctx.cardsPaid = true;
      ctx.card = card;   // 1 card per account: remember it → rebuys reuse this exact card
      if (ctx.payment) ctx.payment = { ...ctx.payment, status: 'succeeded', resolvedAt: new Date().toISOString() };
      ctx.persist?.(ctx);
      await scheduleNextRebuy(ctx, card, log, page);
      if (ctx.streamer) await streamerBlurPayment(page, false);
      return { ok: true, attempts };
    }
    let why = result ? result.reason : (sawPendingAuth ? 'pending-auth' : 'timeout');
    // pressed COMPLETE PURCHASE but the network saw NOTHING (click missed / button didn't submit) → aborted, not
    // 'unknown': an 'unknown' intent blocks new submissions for 15 min (PENDING_WINDOW_MS)
    if (!result && !net.length) why = 'no-response';
    // intent outcome: only an explicit rejection is a decline; pendingAuth / timeout stay UNRESOLVED (unknown)
    if (ctx.payment) {
      ctx.payment = {
        ...ctx.payment,
        status: why === 'pending-auth' ? 'pending' : why === 'timeout' ? 'unknown' : why === 'no-response' ? 'aborted' : 'declined',
        reason: why,
        resolvedAt: new Date().toISOString(),
      };
      ctx.persist?.(ctx);
    }
    if (result && result.forceNewCard) {
      ctx.forceNewCard = true;
      ctx.persist?.(ctx);
      log('  [card] saved-card verification failed — will retry with full card entry (Switch card)');
    }
    ctx.event?.('purchase', { ok: false, cardLast4: String(card.number).slice(-4), reason: why, ms: Date.now() - pressStart });
    await captureCardEvent(page, result ? 'declined' : 'timeout', { card: mask(card), ok: false, reason: why, net: netLog });
    attempts.push({ card: mask(card), ok: false, reason: why });
    recordCardResult(card, false, { email: ctx.profile?.email, reason: why, meta: { net: netLog } });
    log(`  [card] ${mask(card)} declined (${why}) → session will end (one card per session)`);
    const technicalDecline = ['no card form', 'no button', 'modal-closed', 'timeout', 'no-response', 'verification-code', 'pending-auth'].includes(why);
    if (!technicalDecline && ctx.cardsPaid) {
      // card declined AFTER a purchase → this account's job is DONE: no more automation control, window stays open
      ctx.done = true;
      ctx.persist?.(ctx);
      log(`  [done] session DONE — card declined — topped up ${Number(ctx.topupSC || 0).toFixed(2)} SC (window stays open, automation moves on)`);
    }
    await setHud(page, 'error', `card •••• ${String(card.number).slice(-4)} declined (${why})`);
    break CARDS;   // one card per session — the next card is used by the next session
    }
  }
  page.off('requestfailed', onPayFail);
  const lastWhy = attempts.length ? attempts[attempts.length - 1].reason : '';
  const technical = ['no card form', 'no button', 'modal-closed', 'timeout', 'no-response', 'verification-code', 'pending-auth'].includes(lastWhy);
  if (ctx.streamer) await streamerBlurPayment(page, false);
  log(technical ? `  [card] card not submitted (${lastWhy}) — card is kept, session restarts` : '  [card] card declined');
  return { ok: false, attempts, stuck: stuckFlag };
}

// ---------------- main state loop ----------------
/** Read the SC amount from the balance panel (label + number) in the lobby. */
async function readBalancePanel(page) {
  return page
    .evaluate(() => {
      const norm = (t) => (t || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      const panels = [...document.querySelectorAll('.balance-panel, [id$="_balance"]')].filter((p) => norm(p.innerText));
      const bar = document.querySelector('[data-testid=lobby-balance-bar]');
      const all = panels.length ? panels : bar ? [bar.closest('.balance-panel') || bar.parentElement] : [];
      for (const p of all) {
        if (!p) continue;
        const t = norm(p.innerText);
        const isSC = /(^|[^A-Za-z])SC([^A-Za-z]|$)/.test(t);
        const m = t.replace(/,/g, '').match(/([0-9][0-9]*(?:\.[0-9]+)?)/);
        if (isSC && m) return { mode: 'SC', value: Number(m[1]) };
        if (/(^|[^A-Za-z])(CC|GC)([^A-Za-z]|$)/.test(t) && m) return { mode: 'CC', value: Number(m[1]) };
      }
      return { mode: null, value: null };
    })
    .catch(() => ({ mode: null, value: null }));
}

/**
 * RULE: right after an account is created the lobby balance bar is switched into SC mode so every balance
 * read (and the GUI SC display) is sweep-coins — never gold/CC. Idempotent.
 */
export async function ensureScMode(page) {
  try {
    let st = await readBalancePanel(page);
    if (!st.mode) return false;                 // no lobby balance bar on screen
    if (st.mode === 'SC') return true;          // already SC — nothing to do (must NOT toggle back)
    await page.evaluate(() => { const sw = document.querySelector('[data-testid=coin-switcher]'); if (sw) sw.click(); }).catch(() => {});
    await sleep(600);
    st = await readBalancePanel(page);
    return st.mode === 'SC';
  } catch { return false; }
}

/** Read the account's SC (redeemable sweep coins) balance — always in SC mode (the bar is toggled on account creation). */
export async function readScBalance(page) {
  try {
    let st = await readBalancePanel(page);
    if (st.mode !== 'SC') { await ensureScMode(page); st = await readBalancePanel(page); }
    return st.mode === 'SC' ? st.value : null;
  } catch { return null; }
}

/** Big in-browser prompt telling the user the proxy is bad and to configure new proxies. */
async function injectProxyPrompt(page, detail = '') {
  await page
    .evaluate(
      (detail) => {
        const root = document.body || document.documentElement;
        if (!root) return;
        let el = document.getElementById('cc-proxy-prompt');
        if (!el) {
          el = document.createElement('div');
          el.id = 'cc-proxy-prompt';
          el.style.cssText =
            'position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:2147483646;max-width:420px;background:rgba(20,12,4,.96);border:1px solid #FBBF24;border-radius:14px;padding:14px 18px;color:#FDE68A;font:600 13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.6);text-align:center;line-height:1.45';
          el.innerHTML =
            '<div style="font-size:15px;letter-spacing:.4px;margin-bottom:6px">⚠  PROXY PROBLEM</div>' +
            '<div id="cc-proxy-detail" style="font-weight:500;color:#FCD34D"></div>' +
            '<div style="font-weight:500;margin-top:6px;color:#FDE68A">This proxy is lagging / failing.<br>Put new proxies in the <b>Proxies</b> box in CrownCoins Control.</div>' +
            '<button id="cc-proxy-retry" style="margin-top:10px;padding:6px 16px;border-radius:8px;border:1px solid #FBBF24;background:rgba(251,191,36,.18);color:#FDE68A;font:600 12px -apple-system,sans-serif;cursor:pointer">RETRY NOW</button>';
          root.appendChild(el);
          el.querySelector('#cc-proxy-retry').addEventListener('click', () => location.reload());
        }
        const d = document.getElementById('cc-proxy-detail');
        if (d) d.textContent = detail || 'Requests are failing through the current proxy.';
      },
      detail
    )
    .catch(() => {});
}

async function removeProxyPrompt(page) {
  await page.evaluate(() => { document.getElementById('cc-proxy-prompt')?.remove(); }).catch(() => {});
}

function fsumSafe(page) {
  try { return allFrames(page).map((f) => f.url().slice(0, 90)).join(' | '); } catch { return ''; }
}

/** Chromium throttles occluded/background windows — bring this profile's window to front & emulate focus. */
async function mainPaid(page, balBefore) {
  const r = await page
    .evaluate(() => {
      const res = performance.getEntriesByType('resource').some((x) => /PurchaseSuccessDialog/i.test(x.name));
      const dlg = document.body.getAttribute('data-dialog') === 'true';
      const m = (document.body.innerText || '').replace(/,/g, '').match(/CC\s*([0-9]{4,})/);
      return { res, dlg, bal: m ? Number(m[1]) : null };
    })
    .catch(() => null);
  if (!r) return false;
  if (r.res) return true;
  if (r.dlg && balBefore !== null && r.bal !== null && r.bal > balBefore) return true;
  return false;
}

async function wakePage(page, log) {
  try {
    if (process.platform === 'win32') {
      execFileSync('powershell', ['-NoProfile', '-Command', "$w=New-Object -ComObject WScript.Shell; $p=Get-Process | Where-Object { $_.MainWindowTitle -ne '' -and $_.ProcessName -like '*Vision*' } | Select-Object -First 1; if ($p) { $w.AppActivate($p.Id) }"], { timeout: 4000, stdio: 'ignore' });
    } else {
      execFileSync('osascript', ['-e', 'tell application "Vision" to activate'], { timeout: 3000, stdio: 'ignore' });
    }
  } catch {}
  try { await page.bringToFront(); } catch {}
  try {
    const c = await page.context().newCDPSession(page);
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await c.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    await c.detach().catch(() => {});
  } catch {}
  const vis = await page.evaluate(() => document.visibilityState + '/' + (document.hasFocus() ? 'focused' : 'unfocused')).catch(() => '?');
  log?.(`  [wake] browser window brought to front (page: ${vis})`);
}

const HUD_STATES = {
  active: { icon: '●', title: 'AUTOMATION IN PROGRESS', color: '#34D399' },
  manual: { icon: '◆', title: 'MANUAL CONTROL', color: '#FBBF24' },
  payment: { icon: '▸', title: 'PAYMENT IN PROGRESS', color: '#A78BFA' },
  wait: { icon: '⏳', title: 'WAITING FOR NEXT BUY', color: '#38BDF8' },
  stuck: { icon: '⏳', title: 'WAITING — STUCK?', color: '#FBBF24' },
  success: { icon: '✓', title: 'PURCHASE SUCCESSFUL', color: '#34D399' },
  error: { icon: '⚠', title: 'ERROR', color: '#F87171' },
  idle: { icon: '●', title: 'IDLE', color: '#94A3B8' },
};

const HUD_ACTION = {
  signup: 'signing up…',
  'confirmation-email': 'waiting for verification email…',
  'verify-page': 'verifying email…',
  'personal-details': 'filling personal details…',
  'billing-address': 'filling billing address…',
  'welcome-bonus': 'claiming welcome bonus…',
  'daily-bonus': 'claiming daily bonus…',
  offer: 'closing offer popup…',
  store: 'opening store → picking {amt}…',
  'phone-number': 'buying & entering phone number…',
  'phone-otp': 'reading SMS code & verifying…',
  'phone-verified': 'phone verified…',
  tutorial: 'skipping tutorial…',
  payment: 'at the {amt} payment window',
  lobby: 'in lobby…',
  landing: 'on landing page…',
  login: 'logging in…',
  'settings-country': 'setting country…',
  'unknown-dialog': 'handling dialog…',
  'unknown-overlay': 'handling overlay…',
  'network-error': 'network error — retrying…',
  unknown: 'loading…',
};
const hudAction = (s, amt) => String(HUD_ACTION[s] || s).replace('{amt}', amt || '$99.99');

/**
 * In-page HUD banner. Lives in a CLOSED Shadow DOM (page CSS can't touch it; naive querySelectorAll won't see the
 * text) and repaints itself from localStorage on EVERY document load (page.addInitScript), so it survives reloads.
 * Countdowns / stuck timers tick INSIDE the page (no CDP traffic).
 * payload = { state, icon, title, color, detail, until, since, total }  (timestamps in ms)
 */
export function hudBoot(p) {
  try {
    if (window.top !== window) return;
  } catch (e) {
    return;
  }
  if (typeof window.__ccHudPaint === 'function') {
    if (p) window.__ccHudPaint(p);
    return;
  }
  const KEY = 'cc-hud-v2';
  const CSS =
    '.hud{position:fixed;bottom:10px;right:12px;z-index:2147483647;display:flex;align-items:flex-start;gap:9px;max-width:min(460px,74vw);padding:8px 14px 11px 12px;border-radius:12px;' +
    'background:linear-gradient(180deg,rgba(9,12,18,.96),rgba(9,12,18,.88));box-shadow:0 6px 22px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06);' +
    'font:600 12px/1.35 "Segoe UI",-apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:.35px;overflow:hidden;border:1px solid var(--c,#34D399);color:var(--c,#34D399);' +
    'pointer-events:none;transition:border-color .25s,color .25s}' +
    '.hud.flash{animation:ccFlash .35s ease-out}' +
    '@keyframes ccFlash{0%{box-shadow:0 0 0 0 var(--c,#34D399)}100%{box-shadow:0 6px 22px rgba(0,0,0,.55)}}' +
    '.sweep{position:absolute;top:0;left:0;width:38%;height:2px;background:linear-gradient(90deg,transparent,var(--c,#34D399),transparent);animation:ccSweep 1.9s linear infinite}' +
    '@keyframes ccSweep{0%{transform:translateX(-120%)}100%{transform:translateX(370%)}}' +
    '.hud[data-state="idle"] .sweep,.hud[data-state="success"] .sweep,.hud[data-state="error"] .sweep,.hud[data-state="manual"] .sweep{animation:none;opacity:0}' +
    '.icon{flex:0 0 auto;font-size:11px;line-height:1.5}' +
    '.hud[data-state="active"] .icon,.hud[data-state="payment"] .icon,.hud[data-state="stuck"] .icon{animation:ccPulse 1.6s ease-in-out infinite}' +
    '@keyframes ccPulse{0%,100%{opacity:1}50%{opacity:.4}}' +
    '.txt{display:flex;flex-direction:column;min-width:0}' +
    '.title{white-space:nowrap;font-weight:700}' +
    '.sub{margin-top:2px;font-weight:500;font-size:11px;letter-spacing:.15px;color:#CBD5E1;white-space:normal;overflow-wrap:anywhere;max-height:3.3em;overflow:hidden}' +
    '.hud[data-state="error"] .sub{color:#FCA5A5}' +
    '.hud[data-state="manual"] .sub,.hud[data-state="stuck"] .sub{color:#FDE68A}' +
    '.end{pointer-events:auto;cursor:pointer;flex:0 0 auto;margin:-2px -4px 0 6px;padding:2px 7px;border-radius:7px;border:1px solid rgba(255,255,255,.18);' +
    'background:rgba(255,255,255,.06);color:#CBD5E1;font-weight:700;font-size:10px;letter-spacing:.4px;line-height:1.5}' +
    '.end:hover{background:rgba(248,113,113,.22);border-color:#F87171;color:#FECACA}' +
    '.bar{position:absolute;left:0;right:0;bottom:0;height:2px;background:rgba(255,255,255,.06)}' +
    '.bar i{display:block;height:100%;width:0;background:var(--c,#34D399);transition:width .4s linear}' +
    '@media (prefers-reduced-motion:reduce){.sweep,.icon,.hud.flash{animation:none!important}}';
  const HTML = '<div class="sweep"></div><span class="icon"></span><div class="txt"><div class="title"></div><div class="sub"></div></div><button class="end" title="End this session and delete it">✕ END</button><div class="bar"><i></i></div>';
  function ref() {
    if (window.__ccHudRef) return window.__ccHudRef;
    const root = document.documentElement || document.body;
    if (!root) return null;
    const host = document.createElement('div');
    host.id = '__ccHud';
    const sh = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style');
    st.textContent = CSS;
    const wrap = document.createElement('div');
    wrap.className = 'hud';
    wrap.innerHTML = HTML;
    sh.appendChild(st);
    sh.appendChild(wrap);
    root.appendChild(host);
    const endBtn = wrap.querySelector('.end');
    if (endBtn)
      endBtn.addEventListener('click', function () {
        try {
          const em = localStorage.getItem('cc-hud-email') || (window.__ccHudPayload && window.__ccHudPayload.email) || '';
          localStorage.setItem('cc-hud-kill', JSON.stringify({ email: em, at: Date.now() }));
          endBtn.textContent = 'ENDING…';
          endBtn.disabled = true;
        } catch (e) {}
      });
    window.__ccHudRef = { host: host, wrap: wrap };
    return window.__ccHudRef;
  }
  function fmt(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }
  function tick() {
    const r = window.__ccHudRef, p = window.__ccHudPayload;
    if (!r || !p) return;
    const sub = r.wrap.querySelector('.sub');
    const bar = r.wrap.querySelector('.bar i');
    let text = p.detail || '';
    let pct = null;
    if (p.until) {
      const rem = p.until - Date.now();
      if (rem > 0) {
        text = (p.detail || 'next purchase') + ' in ' + fmt(rem);
        pct = p.total ? Math.min(100, Math.max(0, Math.round((1 - rem / p.total) * 100))) : 0;
      } else {
        text = (p.detail || 'next purchase') + ' — due now, waiting for the worker…';
        pct = 100;
      }
    } else if (p.since) {
      const el = Math.max(0, Math.round((Date.now() - p.since) / 1000));
      text = (p.detail ? p.detail + ' · ' : '') + el + 's';
      pct = p.total ? Math.min(100, Math.round((el * 1000 / p.total) * 100)) : 30;
    }
    if (sub && sub.textContent !== text) sub.textContent = text;
    if (bar) bar.style.width = (pct == null ? 0 : pct) + '%';
  }
  function paint(p) {
    if (!p) {
      try { p = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { p = null; }
    }
    if (!p) p = { state: 'idle', icon: '\u25cf', title: 'IDLE', color: '#94A3B8', detail: '' };
    try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) {}
    const r = ref();
    if (!r) return;
    const wrap = r.wrap;
    const prev = wrap.getAttribute('data-state');
    wrap.setAttribute('data-state', p.state || 'active');
    wrap.style.setProperty('--c', p.color || '#34D399');
    const ic = wrap.querySelector('.icon');
    if (ic) ic.textContent = p.icon || '●';
    const tt = wrap.querySelector('.title');
    if (tt) tt.textContent = p.title || '';
    if (prev && prev !== p.state) {
      wrap.classList.remove('flash');
      void wrap.offsetWidth;
      wrap.classList.add('flash');
    }
    try { if (!p.email) p.email = localStorage.getItem('cc-hud-email') || ''; } catch (e) {}
    window.__ccHudPayload = p;
    tick();
  }
  window.__ccHudPaint = paint;
  if (!window.__ccHudTimer) {
    window.__ccHudTimer = setInterval(() => {
      // self-heal: the site can wipe <html> children or the payload can be empty → re-create + repaint
      if (!window.__ccHudRef || !window.__ccHudRef.host || !window.__ccHudRef.host.isConnected) {
        window.__ccHudRef = null;
        paint(window.__ccHudPayload || null);
      } else tick();
    }, 1000);
  }
  paint(p || null);
}

/**
 * Update the in-page banner. `detail === null/undefined` CLEARS the sub-line (no stale card text).
 * opts: { until, since, total, title, icon, color } — until/since/total in ms; the page ticks the countdown itself.
 */
async function setHud(page, state, detail, opts = {}) {
  const st = HUD_STATES[state] || HUD_STATES.active;
  const payload = {
    state,
    icon: opts.icon || st.icon,
    title: opts.title || st.title,
    color: opts.color || st.color,
    detail: detail === undefined || detail === null ? '' : String(detail).slice(0, 220),
    until: Number(opts.until) || 0,
    since: Number(opts.since) || 0,
    total: Number(opts.total) || 0,
  };
  await page.evaluate(hudBoot, payload).catch(() => {});
}

async function ensureManualWatcher(page) {
  await page
    .evaluate(() => {
      if (window.__ccWatch) return;
      window.__ccWatch = true;
      window.__ccManualAt = 0;
      let last = null, burst = 0, t0 = performance.now();
      addEventListener('mousemove', (e) => {
        const n = performance.now();
        if (last) {
          const d = Math.hypot(e.clientX - last.x, e.clientY - last.y);
          if (d > 0 && d < 45) burst++;
        }
        last = { x: e.clientX, y: e.clientY };
        if (n - t0 > 800) {
          if (burst >= 8 && !(window.__ccAutoMove && n - window.__ccAutoMove < 700)) window.__ccManualAt = Date.now();   // smooth hand-driven movement = human
          burst = 0; t0 = n;
        }
      }, true);
      addEventListener('keydown', (e) => { if (e.isTrusted && !e.repeat && e.key.length === 1) window.__ccManualTypingAt = Date.now(); }, true);
    })
    .catch(() => {});
}

/**
 * The "virtual pack" reward (A FREE PACK ON US! 3 CARDS / 1 CLAIM NOW) is an event-trigger gift modal; claiming it
 * starts a pack-opening animation inside the metagames game frame which becomes a FULL-SCREEN COVER ABOVE DIALOGS
 * (`[class*=aboveDialogs]`, z-index 10000). While that cover is up every click is eaten — the store's $99.99
 * package and the payment "Credit Card" button get swallowed (logs: "[store] picked $99.99" looping for 45s,
 * Credit Card clicks doing nothing, then "Oops! Something went wrong"). Cover must be tapped through to finish.
 */
/**
 * Crown Jackpot lobby popup: an <iframe src=".../jackpot?dataTestId=jackpot-dialog-iframe"> rendered fullscreen
 * in a transparent cover (z 9999) that EATS every click on the page (seen swallowing COMPLETE SIGN UP for 69s).
 * Close it via its own button inside the iframe ([data-testid=jackpot-lobby-close]); fallback: make the cover
 * click-through so the flow can continue. Returns true when the popup was present/handled.
 */
async function dismissJackpotPopup(page, log = () => {}) {
  const frames = page.frames().filter((f) => /\/jackpot/i.test(f.url()));
  if (!frames.length) return false;
  for (const f of frames) {
    const r = await f
      .evaluate(() => {
        const b = document.querySelector('[data-testid=jackpot-lobby-close], button[aria-label="Close"]');
        if (!b) return { ok: false };
        b.click();
        return { ok: true };
      })
      .catch(() => ({ ok: false }));
    if (r.ok) {
      log('  [jackpot] closed the Crown Jackpot popup');
      await sleep(350);
      return true;
    }
  }
  // fallback: the cover/iframe must not swallow clicks
  const hid = await page
    .evaluate(() => {
      const ifr = [...document.querySelectorAll('iframe')].find((f) => /jackpot/i.test(f.src || ''));
      if (!ifr) return 0;
      const cov = ifr.closest('[class*=_cover_ i]') || ifr.parentElement || ifr;
      cov.style.pointerEvents = 'none';
      ifr.style.pointerEvents = 'none';
      return 1;
    })
    .catch(() => 0);
  if (hid) {
    log('  [jackpot] jackpot cover made click-through (pointer-events none)');
    return true;
  }
  return true;
}

/**
 * GENERIC fullscreen iframe popup handler: any iframe rendered big (>=50% x 40% of the viewport) inside a top cover
 * (z >= 9000 or a `_cover_` / `aboveDialogs` class) sits ABOVE the app dialogs and EATS clicks.
 * Seen so far: Crown Jackpot (dataTestId=jackpot-dialog-iframe) and Crown Collections (collection?dataTestId=sets-iframe,
 * only "Tap to continue", no close button). For each: click a close/continue control INSIDE the frame; if nothing
 * matches, make the cover click-through so the flow can work underneath.
 */
async function dismissOverlayIframe(page, log = () => {}) {
  const covers = await page
    .evaluate(() => {
      const isVis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 40 && r.height > 40 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0.05; };
      const out = [];
      const seen = new Set();
      for (const e of document.querySelectorAll('[class*=_cover_ i], [class*=aboveDialogs i]')) {
        if (!isVis(e) || seen.has(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < innerWidth * 0.45 || r.height < innerHeight * 0.35) continue;
        const ifr = e.querySelector('iframe');
        if (!ifr) continue;
        seen.add(e);
        out.push({ src: ifr.src || '' });
      }
      return out;
    })
    .catch(() => []);
  if (!covers.length) return false;
  let touched = false;
  for (const c of covers) {
    const frame = allFrames(page).find((f) => {
      const u = f.url();
      return u && c.src && (u === c.src || c.src.startsWith(u.split('?')[0]) || u.startsWith(c.src.split('?')[0]));
    });
    if (!frame) continue;
    for (let i = 0; i < 3; i++) {
      const r = await frame
        .evaluate(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 2 && r.height > 2 && s.display !== 'none' && s.visibility !== 'hidden'; };
          const label = (e) => ((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('data-testid') || '') + ' ' + String(e.className || '')).replace(/\s+/g, ' ').trim();
          const btn = [...document.querySelectorAll('[data-testid*=close i],[aria-label*=close i],[class*=close i],button,[role=button],div,span,a')].filter(vis)
            .find((e) => /^(close|×|x)$/i.test((e.innerText || '').trim()) || /close|tap to continue|continue|got it|dismiss|^ok$/i.test(label(e)) && (e.innerText || '').trim().length < 30);
          if (btn) { btn.click(); return { clicked: (btn.innerText || btn.getAttribute('data-testid') || btn.getAttribute('aria-label') || 'close').trim().slice(0, 24) }; }
          return null;
        })
        .catch(() => null);
      if (!r) break;
      touched = true;
      log(`  [overlay] iframe popup (${c.src.replace(/^https?:\/\/[^/]+/, '').split('?')[0].slice(0, 30)}) → clicked "${r.clicked}"`);
      await sleep(700);
    }
  }
  // whatever is STILL covering must not swallow clicks
  const hid = await page
    .evaluate(() => {
      const isVis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 40 && r.height > 40 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0.05; };
      let n = 0;
      for (const e of document.querySelectorAll('[class*=_cover_ i], [class*=aboveDialogs i]')) {
        if (!isVis(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < innerWidth * 0.45 || r.height < innerHeight * 0.35) continue;
        if (e.querySelector('.eventTriggerWrapper')) continue;   // pack offers are handled by the offer state
        if (getComputedStyle(e).pointerEvents === 'none') continue;
        e.style.pointerEvents = 'none';
        n++;
      }
      return n;
    })
    .catch(() => 0);
  if (hid) {
    log(`  [overlay] made ${hid} fullscreen iframe cover(s) click-through`);
    touched = true;
  }
  return touched;
}

async function coverVisible(page) {
  return page
    .evaluate(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 50 && r.height > 50 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0.05; };
      return [...document.querySelectorAll('[class*="_cover_"], [class*=aboveDialogs]')].some(vis);
    })
    .catch(() => false);
}

/**
 * Let the pack-opening reveal play out: tap the cover at a few sensible points, re-press CLAIM when only the
 * wrapper is left, and consider it done as soon as the wrapper closes itself. Falls back to CSS-hiding the cover.
 */
async function clearPackReveal(page, log = () => {}, { maxMs = 22000 } = {}) {
  const t0 = Date.now();
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight })).catch(() => ({ w: 1200, h: 589 }));
  const pts = [[0.5, 0.5], [0.5, 0.72], [0.35, 0.45], [0.65, 0.45], [0.5, 0.3], [0.5, 0.82], [0.25, 0.5], [0.75, 0.5]];
  let i = 0, taps = 0, waits = 0;
  while (Date.now() - t0 < maxMs) {
    const st = await page
      .evaluate(() => {
        const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 50 && r.height > 50 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0.05; };
        return {
          wrapper: Boolean(document.querySelector('.eventTriggerWrapper')),
          cover: [...document.querySelectorAll('[class*="_cover_"], [class*=aboveDialogs]')].some(vis),
          cta: Boolean(document.querySelector('#event_trigger_cta_btn')),
        };
      })
      .catch(() => ({ wrapper: false, cover: false, cta: false }));
    if (!st.wrapper) {
      if (st.cover) {
        // no pack offer, but an `aboveDialogs` cover is still up: the WARM metagames iframe cover (iframe src ?warm=1…)
        // sits at z 10000 with pointer-events:auto and EATS every click (seen looping [store] picked $99.99 forever).
        // Hide it — the warm frame is only a preload, not the game in use.
        const hid = await page
          .evaluate(() => {
            let n = 0;
            for (const e of document.querySelectorAll('[class*="_cover_"], [class*=aboveDialogs]')) {
              if (e.getBoundingClientRect().width < 50) continue;
              const ifr = e.querySelector('iframe');
              if (ifr && /warm=1/.test(ifr.src || '')) {
                e.style.pointerEvents = 'none';
                e.style.display = 'none';
                n++;
              }
            }
            return n;
          })
          .catch(() => 0);
        if (hid) log(`  [cover] hid ${hid} warm-frame cover(s) above dialogs (they were eating clicks)`);
        return true;
      }
      log(`  [pack] pack reveal finished after ${taps} tap(s)`);
      return true;
    }
    if (st.cover) {
      const p = pts[i++ % pts.length];
      // element-relative tap on the covering iframe element (fall back to the raw viewport point)
      const covered = await clickElFraction(page, '[class*=aboveDialogs] iframe, [class*=aboveDialogs]', p[0], p[1]).catch(() => null);
      if (!covered) await page.mouse.click(Math.round(vp.w * p[0]), Math.round(vp.h * p[1])).catch(() => {});
      taps++;
      if (taps === 1) log('  [pack] pack-reveal cover is up — tapping through the pack…');
      await sleep(650);
    } else if (st.cta) {
      await clickGiftClaim(page).catch(() => {});   // claim didn't register yet → press CLAIM again
      waits++;
      await sleep(700);
    } else {
      await sleep(500);
    }
  }
  const hid = await page
    .evaluate(() => {
      const els = [...document.querySelectorAll('[class*=aboveDialogs]')];
      els.forEach((e) => { e.style.display = 'none'; e.style.pointerEvents = 'none'; });
      return els.length;
    })
    .catch(() => 0);
  if (hid) log(`  [pack] cover would not close after ${taps} tap(s) — hidden via CSS (${hid} element(s))`);
  return false;
}

/** Is the event-trigger gift ("virtual pack") modal up? Returns its CTA text. */
async function giftOfferInfo(page) {
  return page
    .evaluate(() => {
      const w = document.querySelector('.eventTriggerWrapper');
      if (!w) return null;
      const cta = w.querySelector('#event_trigger_cta_btn, [data-testid=ACTION_BTN] button, [data-testid=ACTION_BTN]');
      const txt = (cta?.innerText || w.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const all = (w.innerText || '').replace(/\s+/g, ' ');
      const pm = all.match(/\$\s?([0-9]+(?:\.[0-9]{2})?)/);        // price advertised by the offer (e.g. $114.99)
      const isGift = Boolean(w.querySelector('[data-testid=METAGAME_REWARD]')) || /claim|open|collect/i.test(txt);
      return { isGift, txt, hasCta: Boolean(cta), price: pm ? Number(pm[1]) : null, full: all.slice(0, 120) };
    })
    .catch(() => null);
}

/** Click the CLAIM button of the gift ("virtual pack") modal. */
async function clickGiftClaim(page) {
  return page
    .evaluate(() => {
      const w = document.querySelector('.eventTriggerWrapper');
      const cta = w && (w.querySelector('#event_trigger_cta_btn') || w.querySelector('[data-testid=ACTION_BTN] button') || w.querySelector('[data-testid=ACTION_BTN]'));
      if (!cta) return { ok: false };
      cta.click();
      return { ok: true, txt: (cta.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 24) };
    })
    .catch(() => ({ ok: false }));
}

/** Warm up the payment SDK hosts (preconnect + preload js.pay.com) so the checkout iframe loads faster. */
async function prewarmPaymentSDK(page) {
  await page
    .evaluate(() => {
      if (window.__ccPrewarmed) return;
      window.__ccPrewarmed = true;
      const add = (rel, href, as) => { const l = document.createElement('link'); l.rel = rel; l.href = href; if (as) l.as = as; document.head.appendChild(l); };
      for (const h of ['https://js.pay.com', 'https://htp.tokenex.com', 'https://cdn.safecharge.com', 'https://hosted.paysafe.com']) add('preconnect', h);
      add('preload', 'https://js.pay.com/v1.js', 'script');
      add('preload', 'https://hosted.paysafe.com/js/v1/latest/paysafe.min.js', 'script');
    })
    .catch(() => {});
}

// Per-state stuck policy (seconds): when a state does not move →
//   sweep  : run the blocker sweep (overlay iframes / jackpot / covers)
//   reload : capture evidence + reload the page (max 2 per state visit)
//   then   : if still stuck → recycle the account fast (declined-like → worker starts a fresh session)
// Replaces the old blanket "45s for everything" threshold (accounts could spin for 40+ minutes).
const STATE_POLICY = {
  unknown: { sweep: 8, reload: 12 },
  'unknown-dialog': { sweep: 8, reload: 12 },
  'unknown-overlay': { sweep: 8, reload: 12 },
  'network-error': { sweep: 6, reload: 10 },
  offer: { sweep: 10, reload: 20 },
  store: { sweep: 12, reload: 22 },
  'personal-details': { sweep: 12, reload: 22 },
  'billing-address': { sweep: 12, reload: 22 },
  'settings-country': { sweep: 10, reload: 20 },
  'welcome-bonus': { sweep: 10, reload: 20 },
  'daily-bonus': { sweep: 10, reload: 20 },
  tutorial: { sweep: 15, reload: 30 },
  'phone-number': { sweep: 15, reload: 30 },
  'phone-otp': { sweep: 15, reload: 30 },
  'phone-verified': { sweep: 8, reload: 15 },
  lobby: { sweep: 12, reload: 25 },
  landing: { sweep: 8, reload: 15 },
  signup: { sweep: 8, reload: 15 },
  login: { sweep: 10, reload: 20 },
  payment: { sweep: 10, reload: 20 },
  'verify-page': { sweep: 8, reload: 15 },
  'confirmation-email': { sweep: 8, reload: 15 },
};
const policyFor = (st) => STATE_POLICY[st] || { sweep: 12, reload: 22 };

export async function runToGoal(page, ctx) {
  const settings = ctx.settings;
  const log = (ctx.log = ctx.log || console.log);
  ctx.screen = ctx.screen || makeScreen(page);
  const pollMs = settings.flow?.pollMs || 1200;
  const maxSeconds = settings.flow?.maxSeconds || 420;
  const goalAmount = settings.store?.goalAmount || '99.99';
  const hudAmt = '$' + String(goalAmount);
  ctx.__lastFullLoadAt = Date.now();   // the page was just opened/attached → treat as a fresh load (avoids a redundant reload)
  // boot the in-page HUD on every document load (it repaints from localStorage → survives reloads)
  try { if (!page.__ccHudInit) { page.__ccHudInit = true; await page.addInitScript(hudBoot); } } catch {}
  try { await page.evaluate((e) => localStorage.setItem('cc-hud-email', e || ''), ctx.profile?.email || ctx.email || ''); } catch {}
  if (!ctx.cards) {
    try {
      if (process.env.CC_CARDS) ctx.cards = JSON.parse(process.env.CC_CARDS);
      else if (Array.isArray(settings.cards)) ctx.cards = settings.cards;
      else {
        // single source of truth: the lib resolves the card (own saved card → next UNCLAIMED rotation card)
        const em = ctx.profile?.email || ctx.email || '';
        const own = accountCard(em);            // the card this account is already bound to (persisted at claim time)
        const c = own || nextUnclaimedCard(em);
        if (c) {
          claimCard(c.number, em);              // ensure the claim exists (idempotent)
          ctx.cards = [c];
          // PERSIST the assigned card on the account immediately — a retried session (no button / proxy hiccup)
          // must come back with the SAME card, not claim a new one and release the old one to another account
          // (that's how ••••8375 ended up on two accounts).
          if (!ctx.card || ctx.card.number !== c.number) { ctx.card = c; ctx.persist?.(ctx); }
        } else ctx.cards = [];
      }
    } catch { ctx.cards = []; }
  }
  // when buying with cards, the billing address must match the card's address (AVS) -> use the first card's address
  const c0 = Array.isArray(ctx.cards) && ctx.cards.length ? ctx.cards[0] : null;
  const useCardBilling = process.env.CC_CARD_BILLING !== '0';   // GUI toggle "use card billing" (default on)
  if (useCardBilling && c0 && c0.street && !c0.zip) {
    (ctx.log || console.log)(`[billing] WARNING: card ${String(c0.number).slice(-4)} has no ZIP in the cards list — falling back to details ZIP ${ctx.profile.zip} (AVS may fail)`);
  }
  const billingProfile = useCardBilling && c0 && c0.street
    ? { ...ctx.profile, street: c0.street, city: c0.city || ctx.profile.city, state: (c0.state || ctx.profile.state || '').toUpperCase(), zip: c0.zip || ctx.profile.zip }
    : ctx.profile;
  log('[flow] automation loop starting…');
  // these two must never block the flow (page.route / evaluate can hang on a busy/closing page)
  const withTimeout = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
  await withTimeout(prewarmPaymentSDK(page), 2500);
  // payment-SDK disk cache + retry layer: the securepay iframe's static SDKs load instantly from ./sdk-cache
  // (0 proxy sockets) and failed payment-host requests are retried 3x instead of staying dead forever.
  try { installPaymentRoute(page, { log }); } catch {}
  // free proxy sockets: block non-essential analytics/chat noise (keeps payment hosts untouched)
  try {
    if (!ctx.__blockedNoise) {
      ctx.__blockedNoise = true;
      await withTimeout(
        page.route(
          /bam\.nr-data\.net|googletagmanager\.com|google-analytics\.com|play\.google\.com\/log|intercom\.io|nexus-websocket|doubleclick\.net|facebook\.net|googlesyndication|nr-data\.net|segment\.(io|com)|optimove\.net|newrelic\.com|kumulos\.com|hotjar\.com|clarity\.ms|fullstory\.com|logrocket\.(com|io)|bugsnag\.com|rollbar\.com|sentry\.io|pixel\.tiktok|analytics\.tiktok|sc-static\.net|snap\.licdn\.com|snapchat\.com|ct\.pinterest\.com|pintrk|bat\.bing\.com|criteo\.(com|net)|taboola\.com|criteo\.net/,
          (route) => route.abort().catch(() => {})
        ),
        1500
      );
    }
  } catch {}
  const t0 = Date.now();
  let deadline = t0 + maxSeconds * 1000;
  let sailed = 0;
  let lastState = '';
  let lobbyTicks = 0;
  let stalled = 0;

  let watchdogTick = 0;
  const goalWatchdogMs = Number(settings.flow?.goalWatchdogMs || 480000);   // 8 min total budget (was 6 min)
  const goalWatchdogIdleMs = Number(settings.flow?.goalWatchdogIdleMs || 60000);   // …only if no state change for 60s
  let lastProgressAt = Date.now();
  let stateSince = Date.now();
  let stuckLogged = false;
  let stuckReloads = 0;
  let proxyBad = false;
  const netFails = [];
  const onNetFail = (r) => {
    const err = (r.failure() && r.failure().errorText) || '';
    if (/PROXY|CONNECTION_FAILED|TIMED_OUT|NAME_NOT_RESOLVED/i.test(err)) netFails.push({ t: Date.now(), url: r.url().slice(0, 90), err });
    while (netFails.length && Date.now() - netFails[0].t > 120000) netFails.shift();
  };
  page.on('requestfailed', onNetFail);
  while (Date.now() < deadline) {
    // human took manual control of the window? hold (don't exit, don't fight) until they stop
    try {
      if ((watchdogTick++ % 3) === 0) {
        await ensureManualWatcher(page);
      }
      const age = await page.evaluate(() => (window.__ccManualAt ? Date.now() - window.__ccManualAt : 1e9)).catch(() => 1e9);
      if (age < 2200) {
        if (!ctx.manualControl) {
          ctx.manualControl = true;
          log('[flow] manual control detected — holding automation while you work');
          await setHud(page, 'manual', 'automation paused — release to resume');
        }
        deadline = Math.max(deadline, Date.now() + 20000);
        await sleep(400);
        continue;
      } else if (ctx.manualControl) {
        ctx.manualControl = false;
        log('[flow] manual control released — resuming automation');
        await setHud(page, 'active', hudAction(lastState || 'unknown', hudAmt));
      }
    } catch {}
    // overall watchdog: still not at the $99.99 goal after 6 min -> capture + restart & resume
    if (!ctx.manualControl && !ctx.__goalWatchdog && Date.now() - t0 > goalWatchdogMs && Date.now() - lastProgressAt > goalWatchdogIdleMs && lastState !== 'payment') {
      ctx.__goalWatchdog = true;
      log(`[watchdog] not at goal after ${Math.round((Date.now() - t0) / 1000)}s (state=${lastState || '?'}) — capturing evidence + restart & resume`);
      await captureCardEvent(page, 'timeout-overall', { ok: false, reason: `not at goal after ${Math.round((Date.now() - t0) / 1000)}s in ${lastState || '?'}`, framesSummary: fsumSafe(page) });
      ctx.persist?.(ctx);
      return { ok: false, stalled: true, reason: 'overall timeout — restart & resume' };
    }
    let st;
    try {
      // a Crown Jackpot popup iframe covers the page and eats clicks — close it before detecting state
      if (Date.now() - (ctx.__jackpotAt || 0) > 3000) {
        ctx.__jackpotAt = Date.now();
        if (page.frames().some((f) => /\/jackpot/i.test(f.url()))) await dismissJackpotPopup(page, log);
        await dismissOverlayIframe(page, log);   // any other fullscreen iframe popup (e.g. Crown Collections)
      }
      // a fullscreen WARM-frame cover (aboveDialogs, iframe ?warm=1, z 10000) also eats clicks (store $99.99 loop) →
      // hide it as soon as it shows up with no pack offer wrapper on screen
      if (Date.now() - (ctx.__warmCoverAt || 0) > 4000) {
        const hid = await page
          .evaluate(() => {
            // NOTE: the warm-frame cover shows up as `_cover_v4r4b_14` (metagames) / `_cover_e28n3_1` (minigames) with
            // or without `_aboveDialogs` — match the whole `_cover_*` family, else it sits at z 9999, pointer-events auto,
            // fullscreen and swallows every click (tutorial / store / order-summary) while looking "invisible".
            let n = 0;
            const covers = [...document.querySelectorAll('[class*="_cover_"], [class*=aboveDialogs]')];
            for (const cov of covers) {
              if (cov.getBoundingClientRect().width < 50 || getComputedStyle(cov).display === 'none') continue;
              const ifr = cov.querySelector('iframe');
              if (!ifr || !/warm=1/.test(ifr.src || '')) continue;        // pack-reveal covers belong to the offer state
              if (document.querySelector('.eventTriggerWrapper')) continue;
              cov.style.pointerEvents = 'none';
              cov.style.display = 'none';
              n++;
            }
            return n;
          })
          .catch(() => 0);
        if (hid) {
          ctx.__warmCoverAt = Date.now();
          log('  [cover] hid the warm-frame cover above dialogs (it was eating clicks)');
        }
      }
      st = await detectState(page);
    } catch (e) {
      if (page.isClosed()) {
        log('[flow] page/browser was closed -> paused (resume any time with: node resume.mjs)');
        ctx.persist?.(ctx);
        return { ok: false, paused: true, reason: 'page closed' };
      }
      log(`[flow] detect error: ${e.message}`);
      await sleep(400);
      continue;
    }
    const { state, info } = st;
    if (state !== lastState) {
      ctx.event?.('state', { state, prev: lastState || null, ms: stateSince ? Date.now() - stateSince : 0 });
      log(`[flow] ${state}${state === 'payment' ? ' ' + (info.paySrc.match(/amount=([\d.]+)/) || [])[1] : ''}${info.dtext ? ' :: ' + info.dtext.slice(0, 90) : ''}`);
      await setHud(page, state === 'payment' ? 'payment' : 'active', hudAction(state, hudAmt));
      if (proxyBad && !['unknown', 'network-error'].includes(state)) {
        proxyBad = false;
        stuckReloads = 0;
        log('[proxy] connection looks healthy again — clearing proxy prompt');
        await removeProxyPrompt(page);
      }
      lastState = state;
      stalled = 0;
      stateSince = Date.now();
      lastProgressAt = Date.now();
      stuckLogged = false;
      ctx.__swept = false;
    } else if (++stalled % 15 === 0) {
      const stuckFor = Math.round((Date.now() - stateSince) / 1000);
      const pol = policyFor(state);
      log(`[flow] (still ${state} for ${stuckFor}s)`);
      await setHud(page, stuckFor >= 10 ? 'stuck' : 'active', hudAction(state, hudAmt), { since: stateSince }).catch(() => {});
      const failsRecent = netFails.filter((f) => Date.now() - f.t < 60000);
      if (!ctx.manualControl) {
        // 1) SWEEP: first sign of no progress → clear blocker overlays (iframe popups, jackpot, covers, offers)
        if (!ctx.__swept && stuckFor >= pol.sweep) {
          ctx.__swept = true;
          log(`[stuck] ${state} stuck ${stuckFor}s → sweeping blocker overlays`);
          if (page.frames().some((f) => /\/jackpot/i.test(f.url()))) await dismissJackpotPopup(page, log).catch(() => {});
          await dismissOverlayIframe(page, log).catch(() => {});
        }
        // 2) RELOAD: capture evidence + reload (max 2), then 3) RECYCLE if still stuck
        if (!stuckLogged && stuckFor >= pol.reload) {
          stuckLogged = true;
          log(`[stuck] stuck in '${state}' for ${stuckFor}s — capturing evidence + frame list`);
          log(`[stuck] frames: ${allFrames(page).map((f) => { try { const u = new URL(f.url()); return (u.pathname + u.search).slice(0, 70); } catch { return f.url().slice(0, 40); } }).filter((u) => u.length > 1 && !/^\/?(chrome|about|new-tab|blank)/.test(u)).join(' | ') || '(none)'}`);
          await captureCardEvent(page, `stuck-${state}`, { ok: false, reason: `stuck in ${state} for ${stuckFor}s`, dialog: (info.dtext || '').slice(0, 300), framesSummary: fsumSafe(page) });
          const proxyLooksBad = failsRecent.length >= 2 || state === 'network-error';
          if (proxyLooksBad) proxyBad = true;
          await wakePage(page, log);
          if (stuckReloads < 2 && !proxyBad) {
            stuckReloads++;
            deadline = Math.max(deadline, Date.now() + 90000);
            log(`[stuck] auto-refreshing page to recover (try ${stuckReloads}/2) ...`);
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            ctx.__lastFullLoadAt = Date.now();
            stateSince = Date.now();
            stuckLogged = false;
            ctx.__swept = false;
            await sleep(1200);
          } else if (failsRecent.length >= 2 || state === 'network-error') {
            proxyBad = true;
            const detail = `${failsRecent.length} failed requests in the last minute (e.g. ${failsRecent[failsRecent.length - 1].err.replace('net::', '')})`;
            log(`[proxy] BAD PROXY detected (${detail}) — switching to another proxy (prompt shown in browser)`);
            await injectProxyPrompt(page, detail);
            log('[proxy] connection keeps failing — handing over to proxy switch & resume');
            ctx.persist?.(ctx);
            return { ok: false, proxyFailed: true, reason: 'proxy connection failed' };
          } else {
            // two reloads did not move the state → the account/session is structurally stuck → RECYCLE fast
            log(`[stuck] '${state}' still stuck after ${stuckReloads} reload(s) (${stuckFor}s) → recycling the session`);
            ctx.done = true;
            ctx.persist?.(ctx);
            return { ok: true, cardPurchase: { ok: false, attempts: [{ card: `stuck-${state}`, ok: false, reason: 'declined' }] }, cardDeclined: true, cardStuck: false, scBalance: ctx.scBalance ?? null, url: page.url() };
          }
        }
      }
    }
    sailed++;

    try {
      switch (state) {
        case 'signup':
          await fillSignupModal(page, ctx);
          break;
        case 'confirmation-email': {
          if (ctx.__linkHandled) { await sleep(500); break; }
          log('  [email] confirmation screen — getting the verification link ...');
          const tryZF = async (ms) => {
            if (!zfConfigured(settings)) return '';
            try {
              return await waitForConfirmationLink(settings, ctx.profile.email, { timeoutMs: ms, pollMs: 2000 });
            } catch { return ''; }
          };
          const clickResend = () =>
            page.evaluate(() => {
              const dlg = document.querySelector('[role=dialog]') || document;
              const el = dlg.querySelector('[data-testid=confirmation-resend-email-btn]') || [...dlg.querySelectorAll('*')].find((e) => /resend email/i.test(e.innerText || '') && e.children.length === 0);
              if (!el) return { ok: false, why: 'not found' };
              const t = (el.innerText || '').trim();
              if (/^resend email\s+in\s+\d+s/i.test(t)) return { ok: false, why: 'cooldown: ' + t };
              el.click();
              return { ok: true, text: t.slice(0, 40) };
            });
          let link = '';
          for (let attempt = 1; attempt <= 3 && !link; attempt++) {
            link = await tryZF(attempt === 1 ? 12000 : 45000);
            if (link) break;
            const r = await clickResend();
            log(`  [email] no mail yet → resend #${attempt}: ${JSON.stringify(r)}`);
            await sleep(1200);
          }
          if (!link && process.stdin.isTTY) {
            link = (await ask('  paste the email verification link: ')).trim();
          }
          if (/^https?:\/\//i.test(link)) {
            ctx.__linkHandled = true;
            log('  [email] link: ' + link.slice(0, 90));
            await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            await page.waitForFunction(() => document.readyState === 'complete' && document.body.innerText.length > 40, undefined, { timeout: 8000, polling: 150 }).catch(() => {});
            const t = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 200)).catch(() => '');
            log('  [email] verification page: ' + t.slice(0, 100));
            await sleep(600);
          } else {
            log('  [email] still no link — retrying ...');
            await sleep(1500);
          }
          break;
        }
        case 'landing':
        case 'login': {
          log(state === 'login' ? '  [login] login dialog open -> filling credentials ...' : '  [login] logged-out landing -> opening login modal ...');
          const modalOpen = await page.locator('[data-testid=login-enter-email-field]').count().catch(() => 0);
          if (!modalOpen) {
            await page.evaluate(() => {
              const b = [...document.querySelectorAll('button,a')].find((x) => /^log\s*in$/i.test((x.innerText || '').trim() || (x.getAttribute('aria-label') || '').trim()));
              (b || [...document.querySelectorAll('button,a')].find((x) => /login/i.test(x.getAttribute('data-testid') || '')))?.click();
            });
            await page.waitForFunction(() => !!document.querySelector('[data-testid=login-enter-email-field]'), undefined, { timeout: 5000, polling: 100 }).catch(() => {});
          }
          await humanPaste(page, '[data-testid=login-enter-email-field]', ctx.profile.email || '', { settle: 280 }).catch(() => {});
          await humanPaste(page, '[data-testid=login-enter-password-field]', ctx.profile.password || '', { settle: 320 }).catch(() => {});
          await sleep(400);
          // trusted click on the dialog's LOG IN button (fall back to JS)
          const loginBtn = page.locator('[role=dialog] button:visible').filter({ hasText: /^\s*log\s*in\s*$/i }).first();
          let clicked = false;
          if (await loginBtn.count().catch(() => 0)) {
            try { await loginBtn.click({ timeout: 2500 }); clicked = true; } catch {}
          }
          if (!clicked) {
            await page.evaluate(() => {
              const d = document.querySelector('[role=dialog]') || document;
              const b = [...d.querySelectorAll('button')].find((x) => /^log\s*in$/i.test((x.innerText || '').trim()) && !x.disabled);
              b?.click();
            });
          }
          await sleep(2500);
          const after = await page.evaluate(() => {
            const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
            const dlg = [...document.querySelectorAll('[role=dialog]')].filter(vis)[0];
            const toast = [...document.querySelectorAll('[role=alert],[class*=toast],[class*=error],[class*=Error]')].map((e) => (e.innerText || '').trim()).filter(Boolean).slice(0, 3);
            return { dlgText: dlg ? (dlg.innerText || '').replace(/\s+/g, ' ').slice(0, 140) : '', toast, loggedIn: /log\s*out/i.test(document.body.innerText || '') };
          });
          log(`  [login] result: ${JSON.stringify(after).slice(0, 200)}`);
          if (!after.loggedIn) {
            ctx.__loginAttempts = (ctx.__loginAttempts || 0) + 1;
            const txt = JSON.stringify(after);
            if (/app-?check|firebase/i.test(txt) && ctx.__loginAttempts % 2 === 1) {
              // stale App Check token -> reload the page (refreshes the token) instead of hammering LOG IN
              log('  [login] App Check token invalid -> reloading page ...');
              await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
              await page.waitForFunction(() => document.readyState === 'complete' && document.body.innerText.length > 40, undefined, { timeout: 8000, polling: 150 }).catch(() => {});
              await sleep(1200);
            } else {
              await sleep(Math.min(5000, 1200 * ctx.__loginAttempts)); // back off
            }
          } else {
            ctx.__loginAttempts = 0;
          }
          break;
        }
        case 'verify-page': {
          log('  [email] verification page shows success -> going home ...');
          await page.goto('https://crowncoinscasino.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await page
            .waitForFunction(() => document.readyState === 'complete' && document.body.innerText.length > 40, undefined, { timeout: 8000, polling: 150 })
            .catch(() => {});
          await sleep(500);
          break;
        }
        case 'personal-details': {
          // the dialog can be detected while it is still mounting — wait for its inputs before typing into nothing
          await page
            .waitForFunction(() => Boolean(document.querySelector('[data-testid=personal-details-first-name-input]')), undefined, { timeout: 10000, polling: 100 })
            .catch(() => {});
          const notes = await fillNameDobTitle(page, ctx.profile);
          if (notes.length) log(`  [details] ${notes.join(' | ')}`);
          await sleep(300);
          const ok = await submitPersonalDetailsModal(page);
          log(`  [details] next/submit -> ${ok}`);
          await sleep(625);
          break;
        }
        case 'billing-address': {
          // A CANADA account (wrong region picked in "Choose your settings") shows Province / Postal Code instead of
          // State / ZIP — the US address fill can never validate → bail out fast and mark the session declined so the
          // worker recycles it instead of looping for 45+ minutes.
          const caDlg = await page
            .evaluate(() => {
              const d = [...document.querySelectorAll('[role=dialog]')].find((x) => x.getBoundingClientRect().width > 1);
              return /province|postal code/i.test(d?.innerText || '');
            })
            .catch(() => false);
          if (caDlg) {
            log('  [billing] account region is CANADA (Province / Postal Code) — unusable, recycling the session');
            ctx.done = true;
            ctx.persist?.(ctx);
            return { ok: true, cardPurchase: { ok: false, attempts: [{ card: 'CA-region', ok: false, reason: 'declined' }] }, cardDeclined: true, cardStuck: false, scBalance: ctx.scBalance ?? null, url: page.url() };
          }
          const manualAddr = process.env.CC_MANUAL_ADDRESS === '1' || settings.flow?.manualAddress === true;
          if (manualAddr) {
            if (!ctx.manualAddrNotified) {
              ctx.manualAddrNotified = true;
              log('  [billing] manual address mode -> fill + submit the address yourself, waiting for it ...');
            }
            await sleep(400);
            break; // poll: as soon as the user submits, the state changes and the flow continues
          }
          if (!ctx.billingCardAddrLogged && billingProfile !== ctx.profile) {
            ctx.billingCardAddrLogged = true;
            log(`  [billing] buying with cards -> using card address: "${billingProfile.street}, ${billingProfile.city} ${billingProfile.state} ${billingProfile.zip}"`);
          }
          const r = await fillBillingAddress(page, billingProfile);
          log(`  [billing] street="${(r.streetChip || '').slice(0, 46)}" zip=${r.zip} state=${r.territory || r.stateTxt} city=${r.city || r.cityTxt} ok=${r.ok}`);
          if (r.notes.length) log(`  [billing] ${r.notes.join(' | ')}`);
          if (!r.ok) { await sleep(350); break; } // retry next tick, don't submit garbage
          await sleep(250);
          let ok = await submitPersonalDetailsModal(page);
          if (!ok) { await sleep(300); ok = await submitPersonalDetailsModal(page); }   // dialog still open → one immediate retry
          if (!ok && ctx.billingSubmitted) ok = true;   // dialog already closed by the first submit → not a failure
          if (ok) ctx.billingSubmitted = true;
          log(`  [billing] submit -> ${ok}`);
          await sleep(625);
          break;
        }
        case 'daily-bonus': {
          ctx.__dailyClicks = (ctx.__dailyClicks || 0) + 1;
          const fy = ctx.__dailyClicks % 2 === 1 ? 0.72 : 0.88;
          const pt = await clickElFraction(page, '[data-testid=daily-bonus-dialog] canvas', 0.5, fy);
          log(`  [daily-bonus] click #${ctx.__dailyClicks} (50%, ${Math.round(fy * 100)}%) ${pt ? 'at ' + pt.x + ',' + pt.y : '(canvas not found)'}`);
          await sleep(700);
          break;
        }
        case 'welcome-bonus': {
          // variant A: DOM button (CLAIM NOW!)
          const r = await jsClick(page, '[data-testid=claim-welcome-bonus-button]');
          if (r.ok) {
            log('  [bonus] clicked CLAIM NOW! button');
            // wait for the dialog to actually go away — otherwise the next tick clicks CLAIM NOW! again
            await page.waitForFunction(() => !document.querySelector('[data-testid=claim-welcome-bonus-button]'), undefined, { timeout: 2500, polling: 150 }).catch(() => {});
            break;
          }
          // variant B: Rive canvas — element-relative click on the canvas bottom centre (where CLAIM lives)
          const pt = await clickElFraction(page, '[data-testid=welcome-bonus] canvas', 0.5, 0.9);
          log(`  [bonus] canvas click (50%, 90%) ${pt ? 'at ' + pt.x + ',' + pt.y : '(canvas not found)'}`);
          await sleep(1500 + Math.floor(Math.random() * 400));   // let the Rive animation react before clicking again
          break;
        }
        case 'offer': {
          ctx.__offerTries = (ctx.__offerTries || 0) + 1;
          // "virtual pack" gift offer (A FREE PACK ON US! 3 CARDS / 1 CLAIM NOW): must be OPENED + CLAIMED.
          // Closing it only (or force-removing the wrapper) leaves the pack-reveal cover on top of every dialog
          // and jams the flow (store $99.99 loop / Credit Card clicks eaten / "Oops! Something went wrong").
          const gift = await giftOfferInfo(page);
          // an offer that advertises a DIFFERENT price (e.g. the $114.99 "5% MORE" upsell) must be closed, not claimed —
          // claiming it opens a payment window for that price and the flow ping-pongs between offer and payment forever.
          const priceMismatch = Boolean(gift && gift.price && Math.abs(Number(gift.price) - Number(goalAmount)) > 0.005);
          if (priceMismatch && !ctx.__offerPriceWarned) {
            ctx.__offerPriceWarned = true;
            log(`  [pack] offer is $${gift.price} (goal $${goalAmount}) → closing it instead of claiming`);
          }
          if (gift && gift.isGift && gift.hasCta && !priceMismatch) {
            if (!ctx.__packClaimed) {
              const r = await clickGiftClaim(page);
              log(`  [pack] gift offer "${gift.txt}" → CLAIM clicked ${JSON.stringify(r)}`);
              ctx.__packClaimed = true;
              await sleep(1100);
            }
            // the site shows the pack-opening reveal (a full-screen cover above dialogs) — let it play out
            const done = await clearPackReveal(page, log);
            if (done) { log('  [pack] gift modal closed after claim'); ctx.__packClaimed = false; ctx.__offerTries = 0; }
            else if (ctx.__offerTries >= 6) {
              // claim loop stuck for ~2 min → give up on the reveal: drop the wrapper + hide the cover so the flow continues
              await page
                .evaluate(() => {
                  document.querySelectorAll('.eventTriggerWrapper').forEach((w) => w.remove());
                  document.querySelectorAll('[class*=aboveDialogs]').forEach((e) => { e.style.display = 'none'; e.style.pointerEvents = 'none'; });
                })
                .catch(() => {});
              log(`  [pack] claim loop stuck after ${ctx.__offerTries} tries — force-removed the gift modal`);
              ctx.__packClaimed = false;
              ctx.__offerTries = 0;
            }
            await sleep(300);
            break;
          }
          let r = await jsClick(page, '[data-testid=layout-close-btn], #event_trigger_close_btn, [data-testid=CLOSE]');
          // generic close element inside the offer wrapper / prize-drop popup
          if (!r.ok) {
            r = await page.evaluate(() => {
              const vis = (e) => { const b = e.getBoundingClientRect(); const st = getComputedStyle(e); return b.width > 2 && b.height > 2 && st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0'; };
              const wrap = document.querySelector('.eventTriggerWrapper, [class*=prizeDrop i], [class*=prize-drop i]');
              if (!wrap) return { ok: false, why: 'no wrapper' };
              const wr = wrap.getBoundingClientRect();
              const cands = [...wrap.querySelectorAll('[data-testid*=close i], [aria-label*=close i], [class*=close i], button, [role=button]')].filter(vis);
              cands.sort((a, b) => {
                const sa = /close/i.test((a.getAttribute('data-testid') || '') + (a.getAttribute('aria-label') || '') + (a.className || '')) ? 0 : 1;
                const sb = /close/i.test((b.getAttribute('data-testid') || '') + (b.getAttribute('aria-label') || '') + (b.className || '')) ? 0 : 1;
                return sa - sb;
              });
              const cand = cands[0] || [...wrap.querySelectorAll('div,span')].find((e) => ['×', 'x', 'X'].includes((e.innerText || '').trim()) && vis(e));
              const detail = { cls: String(wrap.className).slice(0, 40), cand: cand ? (cand.tagName + ':' + String(cand.className).slice(0, 30)) : 'none', rect: [Math.round(wr.x), Math.round(wr.y), Math.round(wr.width), Math.round(wr.height)] };
              if (cand) { cand.click(); return { ok: true, how: 'wrapper-close-el', detail }; }
              return { ok: false, why: 'no close el', detail };
            });
          }
          // corner-click fallback: offer/prize popups usually have an X image at the top-right of the overlay
          if (!r.ok) {
            const rect = await page.evaluate(() => {
              const wrap = document.querySelector('.eventTriggerWrapper, [class*=prizeDrop i], [class*=prize-drop i]');
              if (!wrap) return null;
              const b = wrap.getBoundingClientRect();
              return { x: b.x, y: b.y, w: b.width, h: b.height };
            }).catch(() => null);
            if (rect && rect.w > 10) {
              const pts = [
                [rect.x + rect.w - 34, rect.y + 34],
                [rect.x + rect.w - 24, rect.y + 24],
                [rect.x + rect.w - 50, rect.y + 50],
                [rect.x + 30, rect.y + 30],
              ];
              const p = pts[(ctx.__offerTries - 1) % pts.length];
              await page.mouse.click(Math.max(2, p[0]), Math.max(2, p[1])).catch(() => {});
              r = { ok: true, how: 'corner-click ' + Math.round(p[0]) + ',' + Math.round(p[1]) };
            } else {
              await page.keyboard.press('Escape').catch(() => {});
              r = { ok: true, how: 'escape' };
            }
          }
          log(`  [offer] close #${ctx.__offerTries} -> ${JSON.stringify(r)}`);
          await sleep(450);
          // still stuck after 4 tries? force-remove the overlay from the DOM so the flow can continue
          if (ctx.__offerTries >= 4) {
            const gone = await page.evaluate(() => {
              const wraps = [...document.querySelectorAll('.eventTriggerWrapper, [class*=prizeDrop i], [class*=prize-drop i]')];
              wraps.forEach((w) => w.remove());
              return wraps.length;
            }).catch(() => 0);
            if (gone) log(`  [offer] force-removed ${gone} offer overlay(s) from DOM`);
            ctx.__offerTries = 0;
          }
          break;
        }
        case 'store': {
          if (ctx.backingOutToTutorial) {
            const r = await jsClick(page, '[data-testid=closeButton]');
            log(`  [store] backing out -> close store ${JSON.stringify(r)}`);
            await sleep(500);
            break;
          }
          if (await coverVisible(page)) await clearPackReveal(page, log);   // a leftover pack-reveal cover would eat this click
          prewarmPaymentSDK(page).catch(() => {});                         // have js.pay.com / tokenex / paysafe warm before $99.99 is clicked
          // before phone verification the pick only exists to trigger the phone dialog — don't re-click every tick
          if (ctx.phoneVerified === false && ctx.__prePhonePickAt && Date.now() - ctx.__prePhonePickAt < 8000) {
            await sleep(250);
            break;
          }
          const r = await pickStorePackage(page, ctx);
          if (ctx.phoneVerified === false) ctx.__prePhonePickAt = Date.now();
          log(`  [store] picked ${r.text || '?'}`);
          await sleep(150);
          break;
        }
        case 'phone-number':
          if (ctx.phoneVerified !== true) ctx.phoneVerified = false;
          if (ctx.pvaRetryAt && Date.now() < ctx.pvaRetryAt) {
            deadline = Math.max(deadline, Date.now() + 60000);   // keep the session alive while waiting for a pvadeals top-up
            await sleep(1000);
            break;
          }
          await fillPhoneNumber(page, ctx);
          await sleep(500);
          break;
        case 'phone-otp': {
          const otpOk = await fillOtp(page, ctx);
          if (otpOk) ctx.phoneVerified = true; // code submitted -> verified, even if the "You're Verified" screen is skipped
          await sleep(625);
          break;
        }
        case 'phone-verified': {
          const r = await clickEnabledButton(page, /done/i, { scope: 'body' });
          ctx.phoneVerified = true;
          log(`  [phone] DONE -> ${JSON.stringify(r.ok)}`);
          await sleep(375);
          break;
        }
        case 'tutorial': {
          const ok = await runTutorial(page, ctx);
          if (ok) {
            ctx.tutorialDone = true;
            ctx.tutorialChecked = true;
            ctx.backingOutToTutorial = false;
            await recheckTutorial(page, ctx);
          }
          break;
        }
        case 'payment': {
          const amt = (info.paySrc.match(/amount=([\d.]+)/) || [])[1];
          const tutorialPending = (settings.tutorial?.enabled !== false && (!ctx.tutorialDone || !ctx.tutorialChecked)) || info.tutorialOverlay;
          const detailsPending = ctx.phoneVerified === false || ctx.billingSubmitted === false;
          // PRICE DRIFT: if the store keeps showing a payment window for an amount that is not the configured goal
          // (e.g. the $99.99 package is replaced by a $114.99 upsell), accept that amount after 2 mismatches
          // instead of looping offer ↔ payment for the whole session.
          const mismatch = Boolean(amt) && amt !== goalAmount;
          if (mismatch) ctx.__amtMismatch = (ctx.__amtMismatch || 0) + 1;
          const amtOk = amt === goalAmount || (mismatch && ctx.__amtMismatch >= 2);
          if (mismatch && amtOk && ctx.__amtMismatch === 2) log(`[flow] store price is $${amt} — goal $${goalAmount} not offered -> accepting $${amt} as the goal`);
          // the payment window is only reachable once phone + billing are done on the site -> self-heal stale flags
          if (amtOk && detailsPending) {
            log(`[flow] payment $${amt} reached with stale detail flags (phone=${ctx.phoneVerified} billing=${ctx.billingSubmitted}) -> marking details done`);
            ctx.phoneVerified = true;
            ctx.billingSubmitted = true;
          }
          if (!tutorialPending && amtOk) {
            log(`[flow] GOAL reached: $${amt} payment window + details done (phone=${ctx.phoneVerified}, billing=${ctx.billingSubmitted}) + tutorial complete`);
            ctx.persist?.(ctx);
            const scLive = await readScBalance(page);
            const scBefore = scLive !== null ? scLive : (ctx.scBalance ?? null);
            if (scLive !== null) { ctx.scBalance = scLive; log(`[sc] balance ${scLive.toFixed(2)} SC before purchase`); }
            else if (scBefore !== null) log(`[sc] last known balance ${Number(scBefore).toFixed(2)} SC (live read blocked by store overlay)`);
            let cardPurchase = null;
            const rebuy = process.env.CC_REBUY === '1';
            if (rebuy && ctx.scBalance != null && scBefore != null && Number(scBefore) >= Number(ctx.scBalance) + 50) {
              log(`[card] rebuy skipped — SC balance already increased (${Number(ctx.scBalance).toFixed(2)} → ${Number(scBefore).toFixed(2)}): purchase already completed`);
              ctx.cardsPaid = true;
              ctx.scBalance = scBefore;
              ctx.persist?.(ctx);
              return { ok: true, amount: amt, tutorialComplete: true, phoneVerified: ctx.phoneVerified !== false, billingSubmitted: ctx.billingSubmitted !== false, cardPurchase: { ok: true, attempts: [], skippedAlreadyPaid: true }, cardDeclined: false, cardStuck: false, scBalance: scBefore, url: page.url() };
            }
            if (ctx.cards && ctx.cards.length && (!ctx.cardsPaid || rebuy)) {
              // IDEMPOTENCY: one in-flight $99.99 per account. If a previous submission is still unresolved,
              // reconcile it against the wallet instead of pressing COMPLETE PURCHASE again (no double charge).
              const pend = unresolvedIntent(ctx);
              if (pend) {
                const rec = await reconcilePendingIntent(page, ctx, log);
                if (rec.outcome === 'settled') {
                  ctx.payment = { ...pend, status: 'succeeded', reconciled: true, resolvedAt: new Date().toISOString(), scAfter: rec.sc };
                  recordTopup(ctx, rec.sc, log);
                  ctx.scBalance = rec.sc;
                  ctx.cardsPaid = true;
                  ctx.card = ctx.card || ctx.cards[0];
                  ctx.persist?.(ctx);
                  log(`[sc] balance ${Number(rec.sc).toFixed(2)} SC after purchase (pending reconciled)`);
                  await scheduleNextRebuy(ctx, ctx.card, log, page);
                  log('[flow] PURCHASE SETTLED while pending — no new submission needed, window stays OPEN');
                  return { ok: true, amount: amt, tutorialComplete: true, phoneVerified: ctx.phoneVerified !== false, billingSubmitted: ctx.billingSubmitted !== false, cardPurchase: { ok: true, attempts: [{ card: `•••• ${pend.cardLast4}`, ok: true, reconciled: true }] }, cardDeclined: false, cardStuck: false, scBalance: ctx.scBalance, url: page.url() };
                }
                // still unknown → do NOT submit again; re-check in retrySeconds (worker fires the entry)
                const retrySec = Math.max(30, Number(rebuyConfig().retrySeconds) || 60);
                scheduleRebuy(ctx.profile?.email, { delaySec: retrySec, consume: false });
                log(`[flow] intent ${pend.id} still unresolved — NO new $99.99 submitted; re-check queued in ${retrySec}s`);
                return { ok: true, amount: amt, tutorialComplete: true, phoneVerified: ctx.phoneVerified !== false, billingSubmitted: ctx.billingSubmitted !== false, cardPurchase: { ok: false, attempts: [{ card: `•••• ${pend.cardLast4}`, ok: false, reason: 'pending-auth' }], stuck: false }, cardDeclined: false, cardStuck: false, scBalance: ctx.scBalance ?? null, url: page.url() };
              }
              if (rebuy) log('[card] rebuy cycle — purchasing $99.99 again on this session');
              log(`[card] starting card purchase (${ctx.cards.length} card(s)) ...`);
              cardPurchase = await purchaseWithCards(page, ctx, ctx.cards);
            }
            const cardDeclined = Boolean(cardPurchase && !cardPurchase.ok);
            const cardStuck = Boolean(cardDeclined && cardPurchase.stuck);
            if (cardPurchase && cardPurchase.ok) log('[flow] PURCHASE SUCCESSFUL — leaving this window/profile OPEN');
            if (cardStuck) log('[flow] PAYMENT STUCK — payment methods did not load; profile will be restarted and the same session resumed');
            else if (cardDeclined && ctx.done) log('[flow] CARD DECLINED — session DONE (already purchased) — window stays OPEN, automation moves on');
            else if (cardDeclined) log('[flow] CARD DECLINED — session will be closed, deleted and restarted');
            return { ok: true, amount: amt, tutorialComplete: true, phoneVerified: ctx.phoneVerified !== false, billingSubmitted: ctx.billingSubmitted !== false, cardPurchase, cardDeclined, cardStuck, scBalance: ctx.scBalance ?? null, url: page.url() };
          }
          if (!tutorialPending && detailsPending && amt === goalAmount) {
            log(`[flow] at payment $${amt} but details pending (phone=${ctx.phoneVerified} billing=${ctx.billingSubmitted}) -> backing out`);
            ctx.backingOutToTutorial = true;
            await closePaymentFrame(page);
            await sleep(450);
            break;
          }
          if (tutorialPending) {
            // tutorial is pending behind the payment dialog -> close payment + store to reveal the tutorial
            log(`[flow] at payment but tutorial pending (done=${ctx.tutorialDone} overlay=${info.tutorialOverlay}) -> backing out to lobby`);
            ctx.backingOutToTutorial = true;
            await closePaymentFrame(page);
            await sleep(700);
          } else {
            log(`[flow] at payment but amount ${amt} != ${goalAmount} (try ${ctx.__amtMismatch || 1}/2)`);
            await closePaymentFrame(page);
            await sleep(700);
          }
          break;
        }
        case 'settings-country': {
          const readSettings = () =>
            page.evaluate(() => {
              const vis = (e) => { const r = e.getBoundingClientRect(); const st = getComputedStyle(e); return r.width > 1 && r.height > 1 && st.visibility !== 'hidden' && st.display !== 'none'; };
              const d = [...document.querySelectorAll('[role=dialog]')].filter(vis).find((x) => /choose your settings/i.test(x.innerText || '')) || [...document.querySelectorAll('[role=dialog]')].filter(vis)[0];
              if (!d) return { has: false };
              const rs = d.querySelector('input[id^=react-select]');
              const box = rs ? rs.closest('[class*=container]') || rs.parentElement : null;
              return {
                has: true,
                country: d.querySelector('input[name=country]')?.value || '',
                selected: (box?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
                menuOpen: document.querySelectorAll('[role=option]').length > 0,
              };
            });

          let st = await readSettings();
          const isUS = (x) => /united states/i.test(x.selected || '') || String(x.country || '').toUpperCase() === 'US';
          // pick "United States of America" and VERIFY: the old one-shot attempt + blind ArrowDown/Enter fallback picked
          // Canada (2026-12-27 02:12, account became CA → billing showed Province/Postal Code). Retry up to 3x, then
          // only continue when the selection really is US.
          for (let tryN = 1; tryN <= 3 && st.has && !isUS(st); tryN++) {
            await page
              .evaluate(() => {
                const d = [...document.querySelectorAll('[role=dialog]')].find((x) => /choose your settings/i.test(x.innerText || ''));
                const inp = (d || document).querySelector('input[id^=react-select]') || (d || document).querySelector('input[role=combobox]');
                inp?.focus();
                inp?.click();
              })
              .catch(() => {});
            await sleep(300);
            // click the option element directly (react-select renders all options in [role=option])
            const clickOpt = () =>
              page
                .evaluate(() => {
                  const opts = [...document.querySelectorAll('[role=option]')];
                  const hit = opts.find((o) => /united states/i.test(o.innerText || ''));
                  if (!hit) return { ok: false, n: opts.length };
                  hit.scrollIntoView({ block: 'center' });
                  hit.click();
                  return { ok: true, t: (hit.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30) };
                })
                .catch(() => ({ ok: false }));
            let r = await clickOpt();
            if (!r.ok) {
              // filter by typing, then click the option
              await page.keyboard.press('Meta+a').catch(() => {});
              await page.keyboard.press('Backspace').catch(() => {});
              await page.keyboard.type('United States', { delay: 50 }).catch(() => {});
              await page
                .waitForFunction(() => [...document.querySelectorAll('[role=option]')].some((o) => /united states/i.test(o.innerText || '')), undefined, { timeout: 2500, polling: 60 })
                .catch(() => {});
              r = await clickOpt();
            }
            log(`  [settings] try ${tryN}: picked US option ${JSON.stringify(r).slice(0, 90)}`);
            await sleep(350);
            await page.keyboard.press('Escape').catch(() => {});
            await sleep(150);
            st = await readSettings();
          }
          if (st.has && !isUS(st)) {
            log(`  [settings] country is still ${st.country || '?'} "${st.selected || ''}" — retrying next tick (NOT submitting)`);
            await sleep(400);
            break;
          }

          // COMPLETE SIGN UP -- JS click (loader overlay intercepts real mouse clicks on this dialog)
          const clicked = await page.evaluate(() => {
            const d = [...document.querySelectorAll('[role=dialog]')].find((x) => /choose your settings/i.test(x.innerText || ''));
            const b = d && [...d.querySelectorAll('button')].find((x) => /complete sign up/i.test((x.innerText || '').trim()) && !x.disabled);
            if (!b) return false;
            b.click();
            return true;
          });
          log(`  [settings] country=${st.country} selected="${st.selected}" complete -> ${clicked}`);
          // the site keeps the dialog mounted after the POST. A full page reload costs 20-30s over the proxy, so first
          // wait briefly for the dialog to close itself, then hide the dialog node; reload only when we did not submit.
          await sleep(500);
          const settingsOpen = () =>
            page
              .evaluate(() => [...document.querySelectorAll('[role=dialog]')].some((x) => /choose your settings/i.test(x.innerText || '') && x.getBoundingClientRect().width > 1))
              .catch(() => false);
          if (clicked && (await settingsOpen())) {
            await page
              .waitForFunction(() => ![...document.querySelectorAll('[role=dialog]')].some((x) => /choose your settings/i.test(x.innerText || '')), undefined, { timeout: 2500, polling: 120 })
              .catch(() => {});
          }
          if (clicked && (await settingsOpen())) {
            const hid = await page
              .evaluate(() => {
                let n = 0;
                for (const d of document.querySelectorAll('[role=dialog]')) {
                  if (/choose your settings/i.test(d.innerText || '') || d.querySelector('input[name=country]')) { d.style.display = 'none'; n++; }
                }
                return n;
              })
              .catch(() => 0);
            log(`  [settings] dialog stayed mounted → hid ${hid} node(s) instead of a full page reload`);
            await sleep(250);
          }
          if (!clicked) {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            ctx.__lastFullLoadAt = Date.now();
            await page
              .waitForFunction(() => document.readyState === 'complete' && document.body.innerText.length > 40, undefined, { timeout: 6000, polling: 150 })
              .catch(() => {});
            await sleep(300);
          }
          break;
        }
        case 'unknown-overlay':
        case 'unknown-dialog': {
          const r = await page.evaluate(() => {
            const visAny = (e) => { const r = e.getBoundingClientRect(); const st = getComputedStyle(e); return r.width > 1 && r.height > 1 && st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0'; };
            const vis = (e) => visAny(e) && getComputedStyle(e).pointerEvents !== 'none';
            const z = (el) => { let m = 0; for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const v = parseInt(getComputedStyle(e).zIndex, 10); if (!isNaN(v)) m = Math.max(m, v); } return m; };
            let dlg = [...document.querySelectorAll('[role=dialog]')].filter(visAny).sort((a, b) => z(b) - z(a))[0];
            if (!dlg) {
              // generic blocker: biggest high-z fixed element under <body>
              dlg = [...document.body.children].filter(visAny).sort((a, b) => z(b) - z(a) || b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
            }
            if (!dlg) return { ok: false, why: 'no dialog' };
            const btns = [...dlg.querySelectorAll('button,[role=button]')].filter(vis).map((b) => ({ b, t: (b.innerText || '').trim(), tid: b.getAttribute('data-testid') || '' }));
            const dismiss = /^(maybe later|not now|no thanks|later|skip|got it|ok|okay|close|done|continue|next|×|x|let.?s go|keep going|start playing|play now)$/i;
            const pick =
              btns.find((x) => dismiss.test(x.t || x.tid)) ||
              btns.find((x) => /maybe later|not now|no thanks|got it|continue|next|ok|close|done|skip/i.test(x.t + ' ' + x.tid)) ||
              btns.find((x) => x.tid.toLowerCase().includes('close'));
            if (!pick) {
              // known popups whose controls are plain divs/spans (no <button>): notification prompt, site error dialog
              const full = (dlg.innerText || '').replace(/\s+/g, ' ').trim();
              const findText = (re) => [...dlg.querySelectorAll('button,[role=button],div,span,a')].filter(vis).find((e) => { const t = (e.innerText || '').trim(); return t.length <= 24 && re.test(t); });
              let el = null;
              if (/subscribe for notifications|be the first to know/i.test(full)) el = findText(/^(not now|no,? thanks|later|maybe later|dismiss|×|x)$/i);
              else if (/something went wrong|apologize for the inconvenience/i.test(full)) el = findText(/^(try again|retry|ok|okay|close|got it)$/i);
              // close-ish icon/div or a literal × glyph (modals like DAILY MISSIONS have no <button> at all)
              if (!el) el = [...dlg.querySelectorAll('[data-testid*=close i],[aria-label*=close i],[class*=close i]')].filter(vis)[0];
              if (!el) el = [...dlg.querySelectorAll('div,span,svg,img,i')].find((e) => /^[×xX✕✖]$/.test((e.innerText || '').trim()) && vis(e));
              if (el) { el.click(); return { ok: true, clicked: 'close-el' }; }
            }
            if (!pick) {
              const r = dlg.getBoundingClientRect();
              const dtext = (dlg.innerText || '').replace(/\s+/g, ' ').slice(0, 120);
              const transitional = !dtext && btns.length === 0;   // empty dialog = still loading/transitioning -> leave it alone
              return { ok: false, wait: transitional, why: transitional ? 'transition dialog (loading) — waiting' : 'no dismiss btn', rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], texts: btns.map((x) => x.t.slice(0, 20)).join('/'), dtext };
            }
            pick.b.click();
            return { ok: true, clicked: pick.t || pick.tid };
          });
          log(`  [dialog] ${r.ok ? 'clicked "' + r.clicked + '"' : r.why + ' :: ' + (r.dtext || '')}`);
          if (!r.ok && r.wait) { ctx.__dlgMiss = 0; await sleep(350); break; }   // loading dialog — don't touch it
          if (r.ok) { ctx.__dlgMiss = 0; await sleep(700); break; }
          // no dismiss control found → corner-click / Escape+backdrop, then force-hide (never loop forever)
          ctx.__dlgMiss = (ctx.__dlgMiss || 0) + 1;
          if (r.rect && r.rect[2] > 20) {
            const [dx, dy, dw, dh] = r.rect;
            if (ctx.__dlgMiss <= 2) {
              ctx.__dlgCorner = ((ctx.__dlgCorner || 0) + 1) % 4;
              const pts = [[dx + dw - 28, dy + 28], [dx + dw - 20, dy + 20], [dx + 28, dy + 28], [dx + dw - 44, dy + 44]];
              const p = pts[ctx.__dlgCorner];
              await page.mouse.click(Math.max(2, p[0]), Math.max(2, p[1])).catch(() => {});
              log(`  [dialog] no text button → corner-click at ${Math.round(p[0])},${Math.round(p[1])}`);
            } else {
              await page.keyboard.press('Escape').catch(() => {});
              await page.mouse.click(Math.max(2, dx - 12), Math.max(2, dy + dh / 2)).catch(() => {});   // backdrop click
              log(`  [dialog] still stuck (${ctx.__dlgMiss}) → Escape + backdrop click`);
            }
            await sleep(350);
            if (ctx.__dlgMiss >= 4) {
              const gone = await page
                .evaluate(() => {
                  let n = 0;
                  for (const d of document.querySelectorAll('[role=dialog]')) {
                    const b = d.getBoundingClientRect();
                    if (b.width > 20 && b.height > 20) { d.style.display = 'none'; n++; }
                  }
                  return n;
                })
                .catch(() => 0);
              log(`  [dialog] force-hid ${gone} dialog(s) after ${ctx.__dlgMiss} failed dismiss attempts`);
              ctx.__dlgMiss = 0;
            }
            break;
          }
          await sleep(600);
          break;
        }
        case 'lobby': {
          ctx.backingOutToTutorial = false;
          // RULE: right after an account is created the balance bar is switched to SC mode (not gold/CC)
          if (!ctx.scModeChecked) {
            const panel = await readBalancePanel(page);
            if (panel.mode === 'CC') log(`[balance] switching balance bar to SC mode (was CC ${panel.value})`);
            const okSc = await ensureScMode(page);
            ctx.scModeChecked = true;
            if (okSc && panel.mode === 'CC') log('[balance] SC mode on');
          }
          if (lobbyTicks === 1 || lobbyTicks % 12 === 0) {
            const scNow = await readScBalance(page);
            if (scNow !== null && scNow !== ctx.scBalance) {
              ctx.scBalance = scNow;
              log(`[sc] balance ${scNow.toFixed(2)} SC`);
            }
          }
          await sleep(pollMs);
          lobbyTicks++;
          // settle popups (they appear with delay)
          const again = await detectState(page);
          if (again.state !== 'lobby') {
            ctx.tutWaitStart = null; // tutorial or popup showed up -> home-screen timer restarts afterwards
            continue;
          }
          if (settings.tutorial?.enabled && !ctx.tutorialChecked) {
            // 1) wait 3s of clean home screen (popups reset the timer because the loop handles them)
            const waitMs = Number(settings.tutorial.homeWaitMs ?? 3000);
            if (!ctx.tutWaitStart) ctx.tutWaitStart = Date.now();
            if (Date.now() - ctx.tutWaitStart < waitMs) {
              await sleep(150);
              continue;
            }
            // 2) fresh load of the homepage to actually *check* the tutorial state
            if (!ctx.tutNavDone) {
              ctx.tutNavDone = true;
              if (Date.now() - (ctx.__lastFullLoadAt || 0) < 30000) {
                // the page was loaded < 30s ago — a 20-30s reload over the proxy buys nothing
                log('[flow] tutorial verify: skipped the homepage reload (page loaded < 30s ago)');
              } else {
                log(`[flow] ${Math.round(waitMs / 1000)}s clean home, no tutorial -> reloading homepage to verify tutorial state ...`);
                await page.goto('https://crowncoinscasino.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
                ctx.__lastFullLoadAt = Date.now();
                await page
                  .waitForFunction(() => document.readyState !== 'loading' && (document.body?.textContent || '').length > 40, undefined, { timeout: 5000, polling: 150 })
                  .catch(() => {});
                await sleep(250);
              }
              ctx.tutWaitStart = Date.now();
              continue;
            }
            // 3) still nothing after a fresh homepage load -> tutorial is completed (allegedly bypassed)
            log('[flow] tutorial check: overlay did not appear on a fresh homepage load -> tutorial is complete');
            ctx.tutorialDone = true;
            ctx.tutorialChecked = true;
          }
          const r = await clickEnabledButton(page, /^buy$/i);
          log(`  [store] BUY -> ${JSON.stringify(r)}`);
          if (!ctx.__prewarmed) { ctx.__prewarmed = true; prewarmPaymentSDK(page).catch(() => {}); }   // warm the payment SDK as soon as we are in the lobby
          await sleep(350);
          break;
        }
        case 'network-error':
          log('[flow] network error page -> reloading');
          ctx.__netErrTries = (ctx.__netErrTries || 0) + 1;
          if (ctx.__netErrTries >= 5 && !ctx.manualControl) {
            log('[proxy] network-error persists — proxy is dead, switching to another proxy');
            ctx.persist?.(ctx);
            return { ok: false, proxyFailed: true, reason: 'proxy connection failed' };
          }
          if (ctx.__netErrTries % 5 === 0) {
            proxyBad = true;
            const lastFail = netFails[netFails.length - 1];
            const detail = `network error page — ${netFails.length} failed requests${lastFail ? ' (e.g. ' + lastFail.err.replace('net::', '') + ')' : ''}`;
            log(`[proxy] BAD PROXY detected (${detail}) — showing "configure new proxies" prompt in the browser`);
            await injectProxyPrompt(page, detail);
            await sleep(600);
          }
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          ctx.__lastFullLoadAt = Date.now();
          await sleep(550);
          break;
        default:
          await sleep(pollMs);
      }
    } catch (e) {
      if (page.isClosed()) {
        log('[flow] page/browser was closed -> paused (resume any time with: node resume.mjs)');
        ctx.persist?.(ctx);
        return { ok: false, paused: true, reason: 'page closed' };
      }
      const emsg = String(e.message || '');
      if (/Execution context was destroyed|Target closed|navigat/i.test(emsg)) { await sleep(300); continue; }   // normal during navigation
      log(`[flow] action error in ${state}: ${emsg}`);
      await setHud(page, 'error', `${state}: ${emsg.split('\n')[0].slice(0, 90)}`);
      await sleep(500);
    }
    ctx.persist?.(ctx);
    await sleep(pollMs);
  }
  return { ok: false, reason: 'timeout', state: lastState };
}

/** Reload the lobby and confirm the tutorial overlay does not come back (= FTUE recorded as complete). */
async function recheckTutorial(page, ctx) {
  if (!ctx.settings.tutorial?.recheckAfterComplete) return true;
  ctx.log?.('[tutorial] rechecking completion after reload ...');
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  ctx.__lastFullLoadAt = Date.now();
  await page
    .waitForFunction(() => document.readyState === 'complete' && document.body.innerText.length > 40, undefined, { timeout: 8000, polling: 150 })
    .catch(() => {});
  await sleep(700);
  if (await tutorialOverlayVisible(page)) {
    ctx.log?.('[tutorial] overlay is back -> running tutorial again');
    return runTutorial(page, ctx);
  }
  ctx.log?.('[tutorial] confirmed complete (no overlay after reload)');
  return true;
}

async function fillSignupModal(page, ctx) {
  const { profile } = ctx;
  await humanPaste(page, '[data-testid=signup-enter-email-field]', profile.email, { settle: 320 }).catch(() => {});
  await humanPaste(page, '[data-testid=signup-enter-password-field]', profile.password, { settle: 340 }).catch(() => {});
  await page.evaluate(() => {
    const cb = document.querySelector('#terms-confirmation');
    if (cb && !cb.checked) cb.click();
  });
  await sleep(625);
  await clickEnabledButton(page, /create\s*account/i, { scope: '[role=dialog]' });
  await sleep(750);
}
