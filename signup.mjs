// CrownCoinsCasino account creator.
// Drives a dedicated Linken-Sphere-style Chromium (spawned from the LS2 helper binary, via the US SOCKS proxy).
//
// Usage: node signup.mjs [--keep] [--profile auto-1]
//   --keep     reuse the existing automation profile (default: wipe it, fresh cookies each account)
//   --no-fill  only prompt and save profile.json
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { attach, promptProfile, loadProfile, ask, logAccount, sleep, ROOT, cdpAlive, cdpURL, positionWindow, windowArgs } from './lib/ls.mjs';
import { loadSettings, startProfileForAccount, startProfileWithFailover, stopProfileForAccount, waitForCdpPort } from './lib/vision.mjs';
import { runToGoal, humanPaste } from './lib/flow.mjs';
import { saveRunState, appendSessionSummary } from './lib/runstate.mjs';
import { ensureWorker } from './lib/rebuy.mjs';
import { emitEvent } from './lib/events.mjs';

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const PROFILE_NAME = getArg('--profile', 'auto-1');
const CDP_PORT = getArg('--port', '9223');
process.env.CDP_PORT = CDP_PORT;
const SHOTS = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

let shotN = 0;
const shot = async (page, name) => {
  const p = path.join(SHOTS, `${new Date().toISOString().slice(11, 19).replace(/:/g, '')}-${name}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return p;
};
const title = (s) => `\n=== ${s} ===`;

// ---------- network-error / reload helpers ----------
const NETERR_RE = /ERR_|This site can.t be reached|No internet|There is something wrong with the proxy|ERR_PROXY|Failed to fetch|Network Error|network error|Something went wrong|temporarily down|can.t be reached/i;

const bodyText = (page) => page.evaluate(() => document.body?.innerText || '').catch(() => '');

async function looksLikeNetError(page) {
  const t = (await bodyText(page)).slice(0, 600);
  return NETERR_RE.test(t);
}

/** Navigate with retries: reloads on browser error pages / blank page / navigation failures. */
async function gotoWithRetry(page, url, { tries = 6, label = 'goto' } = {}) {
  for (let i = 1; i <= tries; i++) {
    if (i > 1) console.log(`  ${label}: retry ${i}/${tries} ...`);
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) {
      console.log('  nav error:', e.message.split('\n')[0]);
    }
    await sleep(1200);
    if (await looksLikeNetError(page)) {
      console.log('  network error page -> reloading ...');
      await sleep(1200);
      continue;
    }
    for (let j = 0; j < 20; j++) {
      const t = await bodyText(page);
      if (t.trim().length > 40 && !NETERR_RE.test(t.slice(0, 600))) return true;
      await sleep(220);
    }
    console.log('  page empty/errored -> reloading ...');
    await sleep(700);
  }
  return false;
}

/** Wait until the page is fully loaded and the reCAPTCHA widget/script is ready. */
async function waitFullLoad(page, maxMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const st = await page
      .evaluate(() => ({
        ready: document.readyState,
        grecaptcha: typeof window.grecaptcha !== 'undefined',
        widget: !!document.querySelector('iframe[src*="recaptcha"], textarea[name=g-recaptcha-response], input[name="cf-turnstile-response"]'),
      }))
      .catch(() => null);
    if (st && st.ready === 'complete' && (st.grecaptcha || st.widget)) return true;
    await sleep(250);
  }
  return false;
}

// ---------- environment bootstrapping ----------
const tcpUp = (port, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const s = net.connect(port, host);
    s.setTimeout(1200);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(false));
  });

function ensureRelay() {
  return tcpUp(1081).then((up) => {
    if (up) return;
    console.log('Starting local SOCKS auth relay on 127.0.0.1:1081 ...');
    const out = fs.openSync(path.join(ROOT, 'relay.log'), 'a');
    const child = spawn(process.execPath, [path.join(ROOT, 'proxy-relay.mjs')], { detached: true, stdio: ['ignore', out, out] });
    child.unref();
  });
}

async function ensureBrowser({ fresh }) {
  const meta = path.join(ROOT, 'profiles', `${PROFILE_NAME}.json`);
  if (await cdpAlive()) {
    if (!fresh) return;
    // kill running automation browser and wipe its profile
    try {
      const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
      if (m.pid) process.kill(m.pid, 'SIGTERM');
    } catch {}
    await sleep(1500);
    fs.rmSync(path.join(ROOT, 'profiles', PROFILE_NAME), { recursive: true, force: true });
  }
  console.log(`Starting automation browser (profile ${PROFILE_NAME}, CDP ${CDP_PORT}) ...`);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'ls-new-session.mjs'), '--port', CDP_PORT, '--profile', PROFILE_NAME, '--fresh', '--proxy', 'socks5://127.0.0.1:1081'], { encoding: 'utf8', timeout: 45000 });
  if (r.status !== 0) throw new Error('Browser failed to start: ' + (r.stdout + r.stderr).slice(-500));
  console.log(r.stdout.trim());
}

// ---------- page interaction helpers ----------
const emailSel = '[data-testid="signup-enter-email-field"]';
const passSel = '[data-testid="signup-enter-password-field"]';

async function dialogText(page) {
  return page.evaluate(() => {
    const d = document.querySelector('[role=dialog]');
    return d ? d.innerText.replace(/\n{2,}/g, '\n').trim() : '';
  }).catch(() => '');
}

async function openSignupModal(page) {
  if (await page.locator(emailSel).count()) return;
  console.log('Opening signup modal ...');
  if (!/crowncoinscasino\.com/.test(page.url())) {
    await page.goto('https://crowncoinscasino.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  // wait (fast poll) until either the known testid button OR any signup CTA text appears on the landing page
  const hasCta = () =>
    page
      .evaluate(() => {
        if (document.querySelector('[data-testid="lander-signup-btn"]')) return true;
        return [...document.querySelectorAll('button,a')].some((x) => /^(join now|join us|sign up|sign me up|get started|play now)$/i.test((x.innerText || '').replace(/\s+/g, ' ').trim()) && x.offsetParent !== null);
      })
      .catch(() => false);
  for (let i = 0; i < 80 && !(await hasCta()); i++) await sleep(250);
  for (let attempt = 0; attempt < 16; attempt++) {
    if (await page.locator(emailSel).count()) {
      await waitFullLoad(page);
      return;
    }
    // 1) known testid button
    const btn = page.locator('[data-testid="lander-signup-btn"]');
    let clicked = false;
    if (await btn.count().catch(() => 0)) {
      clicked = await btn.first().click({ timeout: 4000 }).then(() => true).catch(() => false);
      if (!clicked) clicked = await page.evaluate(() => { const b = document.querySelector('[data-testid="lander-signup-btn"]'); if (b) { b.click(); return true; } return false; }).catch(() => false);
    }
    // 2) fallback: click the visible signup CTA (JOIN NOW / SIGN UP / JOIN US …) in priority order
    if (!clicked) {
      clicked = await page
        .evaluate(() => {
          const prio = [/^join now$/i, /^join us$/i, /^sign up$/i, /^sign me up$/i, /^get started$/i, /^play now$/i, /join us|sign\s*up|sign me up/i];
          const els = [...document.querySelectorAll('button,a')].filter((x) => x.offsetParent !== null);
          for (const rx of prio) {
            const b = els.find((x) => rx.test((x.innerText || '').replace(/\s+/g, ' ').trim()));
            if (b) { b.scrollIntoView({ block: 'center' }); b.click(); return true; }
          }
          return false;
        })
        .catch(() => false);
    }
    console.log(`  signup CTA click attempt ${attempt + 1}: ${clicked ? 'clicked' : 'no CTA found'}`);
    for (let i = 0; i < 16; i++) {
      await sleep(250);
      if (await page.locator(emailSel).count()) return;
    }
  }
  throw new Error('Signup modal did not open');
}

function pressSavePassword() {
  if (process.env.CC_SAVE_PASSWORD === '0') return;
  if (process.platform !== 'darwin') return;   // macOS-only osascript convenience
  try {
    const r = spawnSync('osascript', [
      '-e', 'tell application "Vision" to activate',
      '-e', 'delay 0.5',
      '-e', 'tell application "System Events" to key code 36',
    ], { encoding: 'utf8', timeout: 6000 });
    if (r.status === 0) console.log('Save-password prompt: pressed Return (Save)');
    else console.log('Save-password prompt: could not press — ' + ((r.stderr || '').trim().slice(0, 90) || 'osascript failed') + ' (grant Accessibility to Terminal to auto-save passwords)');
  } catch (e) {
    console.log('Save-password prompt: ' + e.message);
  }
}

function validatePassword(pw) {
  const probs = [];
  if (pw.length < 8) probs.push('need 8+ characters');
  if (!/[A-Z]/.test(pw)) probs.push('need 1 capital letter');
  if (!/[0-9]/.test(pw)) probs.push('need 1 number');
  if (!/[^A-Za-z0-9]/.test(pw)) probs.push('need 1 symbol');
  return probs;
}

async function selectCountry(page, code) {
  const cur = await page.evaluate(() => document.querySelector('input[name=country]')?.value || '');
  if (!code || cur.toUpperCase() === code.toUpperCase()) return cur || code.toUpperCase();
  if (!cur && code.toUpperCase() === 'US') return 'US'; // default
  const names = { US: 'United States', CA: 'Canada', GB: 'United Kingdom', AU: 'Australia', DE: 'Germany' };
  const name = names[code.toUpperCase()] || code;
  console.log(`Selecting country ${name} (was ${cur}) ...`);
  await page.evaluate(() => document.querySelector('#react-select-2-input, input[id^="react-select"]')?.scrollIntoView({ block: 'center' }));
  await page.evaluate(() => document.querySelector('#react-select-2-input, input[id^="react-select"]')?.focus());
  await page.keyboard.type(name, { delay: 65 });
  await sleep(1200);
  const opt = page.locator('[role=option]').filter({ hasText: new RegExp(name, 'i') }).first();
  if (await opt.count()) {
    await opt.click({ force: true }).catch(() => page.evaluate(() => document.querySelector('[role=option]')?.click()));
    await sleep(500);
  } else {
    console.log('  ! country option not found — keeping default', cur);
  }
  return page.evaluate(() => document.querySelector('input[name=country]')?.value || '');
}

async function fillSignupForm(page, profile) {
  await openSignupModal(page);
  await humanPaste(page, emailSel, profile.email, { settle: 340 });
  await humanPaste(page, page.locator(passSel), profile.password, { settle: 360 });
  // verify the fields really hold what we typed (autofill / re-render can leave garbage) and refill if not
  const got = await page
    .evaluate(
      ([es, ps]) => ({
        email: document.querySelector(es)?.value ?? null,
        pass: document.querySelector(ps)?.value ?? null,
      }),
      [emailSel, passSel]
    )
    .catch(() => ({ email: null, pass: null }));
  if (got.email !== profile.email) {
    console.log(`  email field had "${String(got.email).slice(0, 60)}" , refilling`);
    await page.locator(emailSel).first().fill(profile.email).catch(() => {});
  }
  if (got.pass !== profile.password) {
    console.log('  password field mismatch, refilling');
    await page.locator(passSel).first().fill(profile.password).catch(() => {});
  }
  const country = await selectCountry(page, profile.country || 'US');
  const checked = await page.evaluate(() => {
    const el = document.querySelector('#terms-confirmation');
    if (!el) return false;
    if (!el.checked) el.click();
    return el.checked;
  });
  console.log(`Filled email=${profile.email} country=${country} terms=${checked}`);
  // wait for the reCAPTCHA token — bounded by WALL CLOCK: an evaluate on a busy page can take >1s, so the old
  // 20-iteration loop burned 35s (09:11:48 -> 09:12:23) without the token ever appearing. 4s cap now.
  const tTok = Date.now();
  let tokSeen = false;
  while (Date.now() - tTok < 4000 && !tokSeen) {
    const tok = await page
      .evaluate(() => {
        const el = document.querySelector('textarea[name=g-recaptcha-response], #g-recaptcha-response, input[name="cf-turnstile-response"]');
        return el ? el.value || '' : '';
      })
      .catch(() => '');
    tokSeen = Boolean(tok && tok.length > 20);
    if (!tokSeen) await sleep(250);
  }
  await sleep(200);
  await shot(page, 'filled');
}

async function submitSignup(page) {
  await page.evaluate(() => {
    const dlg = document.querySelector('[role=dialog]');
    if (dlg?.parentElement) dlg.parentElement.scrollTop = dlg.parentElement.scrollHeight;
    const b = [...document.querySelectorAll('button')].find((x) => /create\s*account/i.test(x.innerText || ''));
    b?.scrollIntoView({ block: 'center' });
  });
  await sleep(300);
  // small human-ish mouse move
  const vp = page.viewportSize() || { width: 1200, height: 586 };
  await page.mouse.move(vp.width * 0.5, vp.height * 0.6, { steps: 4 }).catch(() => {});
  const btn = page.locator('button:visible').filter({ hasText: /create\s*account/i }).first();
  let res = 'notfound';
  if (await btn.count().catch(() => 0)) {
    try {
      await btn.click({ timeout: 6000 });
      res = 'clicked';
    } catch {
      res = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find((x) => /create\s*account/i.test(x.innerText || ''));
        if (!b) return 'notfound';
        if (b.disabled) return 'disabled';
        b.click();
        return 'clicked(js)';
      });
    }
  } else {
    res = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /create\s*account/i.test(x.innerText || ''));
      if (!b) return 'notfound';
      if (b.disabled) return 'disabled';
      b.click();
      return 'clicked(js)';
    });
  }
  console.log('CREATE ACCOUNT:', res);
  return res;
}

async function submitAndWait(page) {
  const api = [];
  const onResp = (r) => {
    const u = r.url();
    if (/api\.crowncoinscasino\.com/.test(u)) api.push({ m: r.request().method(), u: u.replace('https://api.crowncoinscasino.com', ''), s: r.status() });
  };
  page.on('response', onResp);
  let ok = false, res = 'clicked';
  for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
    const baseText = await dialogText(page);
    api.length = 0;
    res = await submitSignup(page);
    if (!res.startsWith('clicked')) {
      // the button can already be gone because the previous submit succeeded → we are on the Confirmation screen
      const bodyNow = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
      if (/confirmation email|verify your email/i.test(bodyNow)) ok = true;
      break;
    }
    let why = 'no response';
    // the CREATE ACCOUNT round trip can take 20-40 s (captcha + signup-gate + send-verify-mail) → poll ~45 s
    for (let i = 0; i < 320; i++) {
      await sleep(140);
      if (api.some((x) => /send-verify-mail|verify.?mail/i.test(x.u) && x.s < 300)) { ok = true; break; }
      const t = await dialogText(page);
      if (/confirmation email/i.test(t)) { ok = true; break; } // already on the "check your email" screen
      if (i % 4 === 0) {
        // the confirmation screen is not always inside [role=dialog] → check the page text as well
        const bodyTxt = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
        if (/confirmation email|verify your email/i.test(bodyTxt)) { ok = true; break; }
      }
      if (t && t !== baseText) {
        const fresh = baseText ? t.replace(baseText, '') : t; // new error text only
        if (/captcha|auth\/|firebase|too many/i.test(fresh)) { why = 'captcha rejected'; break; }
        if (/already|exists|invalid|too many/i.test(fresh) && !/already have an account/i.test(fresh)) {
          why = 'form error'; res = 'err:' + fresh.slice(0, 120); break;
        }
      }
    }
    if (ok) break;
    console.log(`  attempt ${attempt} failed (${why}); retrying ...`);
    if (why === 'form error' || why === 'captcha rejected') break;   // reload page for a fresh reCAPTCHA token on the next outer attempt
    await sleep(350);
  }
  if (ok) await sleep(700);
  page.off('response', onResp);
  return { ok, api, res, text: await dialogText(page) };
}

async function waitForUserLink() {
  console.log('@@NEED_LINK@@');
  for (let i = 0; i < 10; i++) {
    const ans = await ask('\nPaste the email verification link (or just Enter to re-show the page state): ');
    if (!ans) continue;
    const m = ans.match(/https?:\/\/\S+/);
    if (m) return m[0].replace(/[)\].,]+$/, '');
  }
  return '';
}

/** On the logged-in home page: complete the "Personal Details" modal (name, DOB, title, country). */
async function completePersonalDetails(page, profile) {
  const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
  // dump any promo popups until Personal Details shows up
  let modalOpen = false;
  for (let i = 0; i < 40; i++) {
    const state = await page.evaluate(() => {
      const dlg = document.querySelector('[role=dialog]');
      return { text: dlg ? dlg.innerText.replace(/\s+/g, ' ').slice(0, 120) : '' };
    });
    if (/personal details/i.test(state.text)) { modalOpen = true; break; }
    if (state.text) {
      // close unrelated popup
      await page.evaluate(() => {
        const dlg = document.querySelector('[role=dialog]');
        const b = dlg && (dlg.querySelector('[data-testid=closeButton]') || dlg.querySelector('[data-testid=confirmation-close-btn]') ||
          [...dlg.querySelectorAll('button')].find((x) => /close|no thanks|skip|later/i.test(x.innerText || '')));
        b?.click();
      });
    }
    await sleep2(1000);
  }
  if (!modalOpen) {
    console.log('  ! Personal Details modal not found — page text:', (await page.evaluate(() => document.body.innerText.slice(0, 200))).replace(/\n/g, ' | '));
    return false;
  }
  console.log('  Personal Details modal found');

  await humanPaste(page, page.locator('[data-testid="personal-details-first-name-input"]'), profile.firstName || '', { settle: 280 }).catch(() => {});
  await humanPaste(page, page.locator('[data-testid="personal-details-last-name-input"]'), profile.lastName || '', { settle: 280 }).catch(() => {});

  // DOB: masked input — type digits only (MMDDYYYY)
  const dobLoc = page.locator('[data-testid="personal-details-date-of-birth-input"]');
  await dobLoc.click().catch(() => {});
  await page.keyboard.press('Meta+a').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  const dobDigits = `${String(profile.dobMonth).padStart(2, '0')}${String(profile.dobDay).padStart(2, '0')}${profile.dobYear}`;
  await dobLoc.type(dobDigits, { delay: 90 }).catch(() => {});
  await page.locator('[data-testid="personal-details-first-name-input"]').click().catch(() => {});
  await sleep2(400);
  console.log('  DOB value:', await dobLoc.inputValue().catch(() => '?'));

  // Title: pick by option text
  const titleWanted = (profile.title || 'Mr').toLowerCase().replace(/\.$/, '');
  const selLoc = page.locator('[data-testid="personal-details-title-select"]');
  const opts = await selLoc.evaluate((el) => [...el.options].map((o) => ({ v: o.value, t: o.text.trim() }))).catch(() => []);
  const hit = opts.find((o) => o.v.toLowerCase().replace(/\.$/, '') === titleWanted || o.t.toLowerCase().replace(/\.$/, '') === titleWanted);
  if (hit) await selLoc.selectOption(hit.v).catch(() => {});
  console.log('  title:', hit ? hit.v : '(kept default)');

  // Country (defaults to US)
  const countryCur = await page.evaluate(() => document.querySelector('[role=dialog] input[name=country]')?.value || '');
  if (profile.country && countryCur.toUpperCase() !== profile.country.toUpperCase()) {
    const names = { US: 'United States', CA: 'Canada', GB: 'United Kingdom', AU: 'Australia' };
    const name = names[profile.country.toUpperCase()] || profile.country;
    const rsInput = page.locator('[role=dialog] input[id^="react-select"]').first();
    await rsInput.evaluate((el) => el.scrollIntoView({ block: 'center' })).catch(() => {});
    await rsInput.focus().catch(() => {});
    await page.keyboard.type(name, { delay: 65 }).catch(() => {});
    await sleep2(1200);
    await page.locator('[role=option]').filter({ hasText: new RegExp(name, 'i') }).first().click({ force: true }).catch(() => {});
    await sleep2(500);
  }

  const api = [];
  const onResp = (r) => {
    const u = r.url();
    if (/api\.crowncoinscasino\.com/.test(u) && /\/user\/profile/.test(u)) api.push(r.status());
  };
  page.on('response', onResp);
  await page.evaluate(() => {
    const dlg = document.querySelector('[role=dialog]');
    const b = [...dlg.querySelectorAll('button')].find((x) => /complete sign up|complete|continue|save/i.test(x.innerText || ''));
    b?.click();
  });
  let ok = false;
  for (let i = 0; i < 30; i++) {
    await sleep2(500);
    if (api.some((s) => s < 300)) { ok = true; break; }
    const still = await page.evaluate(() => {
      const dlg = document.querySelector('[role=dialog]');
      return dlg ? /personal details/i.test(dlg.innerText) : false;
    });
    if (!still && i > 3) { ok = true; break; }
  }
  page.off('response', onResp);
  console.log('  profile api:', api.join(',') || '(no response seen)', '| completed:', ok);
  if (!ok) {
    const dt = await page.evaluate(() => document.querySelector('[role=dialog]')?.innerText.replace(/\n{2,}/g, '\n').slice(0, 400) || '');
    console.log('  modal text:', dt || '(closed)');
  }
  return ok;
}

// ---------- main ----------
async function main() {
  const tStart = Date.now();
  // --details '<json>' | --details <file.json>  -> non-interactive details (used by the desktop UI)
  const detailsArg = getArg('--details', null);
  let profile;
  if (detailsArg) {
    let d = {};
    try {
      if (detailsArg.trim().startsWith('{')) d = JSON.parse(detailsArg);
      else d = JSON.parse(fs.readFileSync(detailsArg, 'utf8'));
    } catch (e) {
      console.log('bad --details: ' + e.message);
      process.exit(1);
    }
    profile = { ...loadProfile(), ...d };
    console.log(`Account: ${profile.firstName} ${profile.lastName} | ${profile.email} | ${profile.street}, ${profile.city} ${profile.state} ${profile.zip}`);
  } else {
    console.log('Account details (Enter keeps the value in brackets):');
    profile = await promptProfile();
  }
  const pwProbs = validatePassword(profile.password || '');
  if (pwProbs.length) console.log('⚠️  Password issues:', pwProbs.join(', '));
  if (args.includes('--no-fill')) return;

  // --- Vision antidetect profile (fingerprint matched to proxy geo) ---
  const settings = loadSettings();
  let proxyName = getArg('--proxy', null) || undefined;
  try { ensureWorker(); } catch {}   // safety net: any producer revives the rebuy worker if it is down
  const slot = Number(getArg('--slot', '-1'));
  const slots = Number(getArg('--slots', '3'));
  const tag = slot >= 0 ? `[#${slot}]` : '';
  const slog = (m) => console.log(slot >= 0 ? `${tag} ${m}` : m);
  const maxProfiles = Number(getArg('--profile-tries', settings.signup?.profileAttempts || 3));
  let vis = null;
  let page = null;
  let pageCtx = null;
  let result = null;

  // round-robin proxy across runs (so repeated accounts don't hammer the same IP)
  if (!proxyName && settings.proxy?.rotate && (settings.proxy.list || []).length > 1) {
    const rotFile = path.join(ROOT, 'proxy-rotation.json');
    let idx = 0;
    try { idx = JSON.parse(fs.readFileSync(rotFile, 'utf8')).next || 0; } catch {}
    proxyName = settings.proxy.list[idx % settings.proxy.list.length].name;
    try { fs.writeFileSync(rotFile, JSON.stringify({ next: idx + 1, last: proxyName })); } catch {}
  }

  for (let ptry = 1; ptry <= maxProfiles && !(result && result.ok); ptry++) {
    // rotate proxies across retries unless the user pinned one with --proxy
    let useProxy = proxyName;
    if (!useProxy && settings.proxy?.list?.length > 1) {
      const names = settings.proxy.list.map((p) => p.name);
      const cur = names.indexOf(settings.proxy.active);
      useProxy = names[(cur + ptry - 1) % names.length];
    }
    console.log(`\nStarting Vision profile (try ${ptry}/${maxProfiles}) ... proxy=${useProxy || settings.proxy.active}`);
    try {
      const wArgs = slot >= 0 && getArg('--tile', '1') !== '0' ? windowArgs(slot, slots) : [];
      vis = await startProfileWithFailover(settings, profile.email, { proxyName: useProxy, log: (m) => console.log('  [proxy] ' + m), args: wArgs });
      console.log(`  folder: ${vis.folder.folder_name} (${vis.folder.id})`);
      console.log(`  profile: ${vis.profile.id} | proxy: ${vis.proxy.name} | ip: ${vis.geo.query} (${vis.geo.city}, ${vis.geo.region} ${vis.geo.countryCode} / ${vis.geo.timezone})`);
      if (!(await waitForCdpPort(vis.port))) throw new Error('Vision CDP port did not come up: ' + vis.port);
      console.log(`  CDP port: ${vis.port}`);
      ({ page, ctx: pageCtx } = await attach({ port: vis.port }));
      if (process.env.CC_TRACE !== '0' && pageCtx) await pageCtx.tracing.start({ screenshots: true, snapshots: true }).catch(() => {});
    } catch (e) {
      // a profile that never exposes CDP (browser start hiccup / proxy) must not kill the whole session —
      // close + delete it and retry on the next proxy (counts against profileAttempts)
      console.log(`  [profile] start/CDP failed: ${String(e.message || e).split('\n')[0].slice(0, 160)}`);
      try {
        if (vis?.folder?.id && vis?.profile?.id) {
          await stopProfileForAccount(settings, vis.folder.id, vis.profile.id).catch(() => {});
          await vis.api?.deleteProfile(vis.folder.id, vis.profile.id).catch(() => {});
        }
      } catch {}
      await sleep(1500);
      continue;
    }
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    if (slot >= 0 && getArg('--tile', '1') !== '0') {
      const b = await positionWindow(page, slot, slots);
      slog(`window slot ${slot}/${slots} -> ${JSON.stringify(b.actual || b)}`);
      // small panel -> zoom out so the site keeps using its desktop layout (innerWidth >= ~1150 CSS px)
      for (let z = 0; z < 6; z++) {
        const w = await page.evaluate(() => innerWidth).catch(() => 0);
        if (w >= 1150) break;
        await page.keyboard.press('Meta+Minus').catch(() => {});
        await sleep(250);
      }
      slog(`innerWidth after zoom: ${await page.evaluate(() => innerWidth).catch(() => '?')}`);
    }
    await sleep(1500);
    await gotoWithRetry(page, 'https://crowncoinscasino.com/', { label: 'home' });
    await openSignupModal(page);

    result = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt > 1) {
        console.log(`\nSignup attempt ${attempt}: reloading page and reopening the form ...`);
        await gotoWithRetry(page, 'https://crowncoinscasino.com/', { label: 'reload' });
        await openSignupModal(page);
      }
      await fillSignupForm(page, profile);
      result = await submitAndWait(page);
      if (result.ok) { pressSavePassword(); await sleep(300); break; }
      console.log('Signup attempt failed:', result.text.split('\n').slice(0, 3).join(' | '));
      await sleep(1500);
    }

    if (result.ok) {
      // persist run state so the flow can be resumed at any time
      saveRunState(profile.email, {
        folderId: vis.folder.id,
        profileId: vis.profile.id,
        proxy: vis.proxy.name,
        ip: vis.geo.query,
        profileDetails: profile,
        stage: 'signed_up',
      });
    }
    if (!result.ok) {
      console.log(`Profile try ${ptry} failed (${result.text.split('\n')[0]}) -> closing + deleting profile, starting a new one ...`);
      await stopProfileForAccount(settings, vis.folder.id, vis.profile.id).catch(() => {});
      await vis.api.deleteProfile(vis.folder.id, vis.profile.id).catch(() => {});
      await sleep(1200);
      vis = null;
    }
  }
  if (!result || !result.ok) throw new Error('Signup did not succeed after ' + maxProfiles + ' profile tries');
  if (!page) throw new Error('no page after signup');
  console.log(title('Signup result'));
  console.log('api:', result.api.map((x) => `${x.s} ${x.m} ${x.u}`).join(' | '));
  console.log(result.text.split('\n').slice(0, 10).join('\n'));
  console.log('screenshot:', await shot(page, 'after-create'));
  if (!result.ok) throw new Error('Signup did not succeed: ' + result.text.slice(0, 300));

  const link = await waitForUserLink();
  if (!link) throw new Error('No verification link provided');
  console.log('Opening verification link ...');
  await gotoWithRetry(page, link, { label: 'verify link' });
  let verifiedText = '';
  let verified = false;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    verifiedText = await page.evaluate(() => document.body.innerText.replace(/\n{2,}/g, '\n').slice(0, 400)).catch(() => '');
    if (/verified|success|invalid|expired|error/i.test(verifiedText)) break;
    if (i > 3 && i % 8 === 0 && (await looksLikeNetError(page))) {
      console.log('  network error on verify page -> reloading link ...');
      await gotoWithRetry(page, link, { label: 'verify reload' });
    }
  }
  verified = /verified|success/i.test(verifiedText) && !/invalid|expired/i.test(verifiedText);
  console.log('Verification page:', verifiedText.split('\n').slice(0, 4).join(' | '));
  await shot(page, 'after-verify');

  console.log('Going to home page to run the post-signup flow (popups -> tutorial -> $99.99 buy window) ...');
  await gotoWithRetry(page, 'https://crowncoinscasino.com/', { label: 'home after verify' });
  await sleep(3000);
  if (await looksLikeNetError(page)) await gotoWithRetry(page, 'https://crowncoinscasino.com/', { label: 'home retry' });
  const flowLogPath = path.join(ROOT, slot >= 0 ? `flow-${slot}.log` : 'flow.log');
  const flowLog = (msg) => {
    const line = `${new Date().toISOString().slice(11, 19)} ${tag} ${msg}`;
    console.log(tag ? `${tag} ${msg}` : msg);
    try { fs.appendFileSync(flowLogPath, line + '\n'); } catch {}
  };
  try { fs.writeFileSync(flowLogPath, ''); } catch {}
  const tFlow = Date.now();
  const runId = tFlow.toString(36);
  const ev = (event, f = {}) => emitEvent({ run: runId, email: profile.email, source: 'signup', event, ...f });
  ev('run_start', { stage: 'signup_done', proxy: vis && vis.proxy ? vis.proxy.name : null });
  const fctx = {
    profile,
    settings,
    log: flowLog,
    event: ev,
    streamer: (() => { try { return process.env.CC_STREAMER === '1' || JSON.parse(fs.readFileSync(path.join(ROOT, 'ui-state.json'), 'utf8')).streamer === true; } catch { return process.env.CC_STREAMER === '1'; } })(),
    persist: (c) =>
      saveRunState(profile.email, {
        folderId: vis.folder.id,
        profileId: vis.profile.id,
        proxy: vis.proxy.name,
        ip: vis.geo.query,
        profileDetails: profile,
        ctx: c,
      }),
  };
  const goal = await runToGoal(page, fctx);
  saveRunState(profile.email, { goal: Boolean(goal && goal.ok), goalInfo: goal, stage: goal && goal.ok ? 'goal' : 'paused' });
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
      ms: Date.now() - tFlow,
    });
    if (pageCtx) {
      if (purchaseOk) await pageCtx.tracing.stop().catch(() => {});
      else {
        const tp = path.join(ROOT, 'captures', `trace-${String(profile.email).replace(/[^a-zA-Z0-9@._+-]/g, '_')}-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`);
        try { fs.mkdirSync(path.join(ROOT, 'captures'), { recursive: true }); await pageCtx.tracing.stop({ path: tp }); console.log('trace saved → ' + tp); }
        catch { await pageCtx.tracing.stop().catch(() => {}); }
      }
    }
  }
  const detailsOk = Boolean(goal && goal.ok);
  await shot(page, 'final');
  const finalURL = page.url();
  const loggedIn = await page.evaluate(() => /log out|my account/i.test(document.body.innerText)).catch(() => false);
  console.log(title('Final state'));
  console.log('URL:', finalURL, '| verified:', verified, '| goal:', JSON.stringify(goal));

  logAccount({
    email: profile.email,
    firstName: profile.firstName,
    lastName: profile.lastName,
    title: profile.title,
    dob: `${profile.dobMonth}/${profile.dobDay}/${profile.dobYear}`,
    verified,
    paymentGoal: goal,
    scBalance: goal ? goal.scBalance ?? null : null,
    loggedIn,
    finalURL,
    vision: { folder: vis.folder.id, profile: vis.profile.id, proxy: vis.proxy.name, ip: vis.geo.query, city: vis.geo.city, region: vis.geo.region, timezone: vis.geo.timezone },
    finishedAt: new Date().toISOString(),
  });
  console.log('\nSaved entry to accounts.json');

  appendSessionSummary({
    email: profile.email,
    outcome: goal && goal.cardPurchase && goal.cardPurchase.ok ? 'SUCCESS' : goal && goal.cardStuck ? 'PAYMENT_STUCK' : goal && goal.cardDeclined ? 'DECLINED' : goal && goal.ok ? 'GOAL' : goal && goal.proxyFailed ? 'PROXY_FAILED' : goal && goal.stalled ? 'STALLED_RESTART' : goal && goal.paused ? 'PAUSED' : 'FAILED',
    attempts: goal && goal.cardPurchase && goal.cardPurchase.attempts,
    scBalance: goal ? goal.scBalance : null,
    proxy: vis && vis.proxy ? vis.proxy.name : '',
    durationSec: (Date.now() - tStart) / 1000,
  });
  const keepOpenArg = getArg('--keep-open', null);
  const cardPaidOk = Boolean(goal && goal.cardPurchase && goal.cardPurchase.ok);
  // a successful card purchase ALWAYS leaves the browser window open — never stop/close that profile
  const keepOpen = cardPaidOk || (keepOpenArg === null ? Boolean(settings.profile?.keepRunningAfterSignup) : keepOpenArg !== '0');
  if (!keepOpen) {
    await stopProfileForAccount(settings, vis.folder.id, vis.profile.id).then((r) => console.log('Vision profile stopped:', JSON.stringify(r).slice(0, 120))).catch((e) => console.log('stop failed:', e.message));
  } else {
    console.log('Vision profile left running at the goal page');
  }
  if (goal && (goal.proxyFailed || goal.stalled)) {
    console.log('PROXY/RESTART — switching proxy and resuming the same session');
    process.exit(5);
  }
  if (goal && goal.paused) {
    console.log('Paused (window closed) — resume anytime with: node resume.mjs');
    process.exit(3);
  }
  if (goal && goal.cardStuck) {
    console.log('PAYMENT STUCK — restart profile and resume the same session');
    process.exit(5);
  }
  if (goal && goal.cardDeclined) {
    console.log('CARD DECLINED — close, delete and restart this session');
    process.exit(4);
  }
  if (!verified || !detailsOk) process.exit(2);
  process.exit(0);
}

main().catch((e) => {
  console.error('\nERROR:', e.message);
  process.exit(1);
});
