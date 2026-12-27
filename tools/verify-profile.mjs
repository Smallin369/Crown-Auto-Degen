#!/usr/bin/env node
// In-browser detection / consistency self-check for a Vision profile.
//
//   node tools/verify-profile.mjs <email>        # verify the profile of that account
//   node tools/verify-profile.mjs --all          # every profile in the folder that is running (or start each? no)
//
// What it checks (from the page, the way a site sees it):
//   - navigator.webdriver (must be false)
//   - window.chrome present, navigator.platform matches the spoofed platform (Windows)
//   - Intl timezone  == proxy geo timezone (ip-api through the same proxy)
//   - navigator.languages / Accept-Language echo == tested country language
//   - WebRTC candidates: public IP must equal the proxy exit IP (no real-IP leak)
//   - WebGL renderer present, screen size sane
// Run it once for every NEW or REBOUND profile (and after any Vision / Playwright / Chrome update — detection
// results are version-coupled: pin versions, re-measure when they move).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { loadSettings, ensureVisionLocal, proxyGeo } from '../lib/vision.mjs';
import { loadRunState } from '../lib/runstate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const emailArg = args.find((a) => !a.startsWith('--'));
const verifyAll = args.includes('--all');

const s = loadSettings();
const token = s.vision.token, localBase = s.vision.localBase, apiBase = s.vision.apiBase;
const H = { 'x-token': token, 'content-type': 'application/json' };
const LH = { 'X-Token': token };
const j = async (url, opt) => {
  const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(15000) });
  return r.json().catch(() => null);
};

async function profileFor(email) {
  const st = loadRunState(email) || {};
  let folderId = st.folderId, profileId = st.profileId;
  if (!folderId) {
    const fs1 = await j(`${apiBase}/folders`, { headers: H });
    folderId = (fs1?.data || []).find((f) => f.folder_name === s.vision.folderName)?.id;
  }
  if (!profileId && folderId) {
    const ps = await j(`${apiBase}/folders/${folderId}/profiles`, { headers: H });
    profileId = (ps?.data?.items || []).find((p) => p.profile_name === email)?.id;
  }
  return { email, folderId, profileId, state: st };
}

function geoFor(proxyName) {
  const p = (s.proxy?.list || []).find((x) => x.name === proxyName);
  if (!p) return null;
  try { return { proxy: p, geo: proxyGeo(p) }; } catch { return { proxy: p, geo: null }; }
}

const CHECKS = [];

async function verifyOne({ email, folderId, profileId, state }) {
  if (!profileId) { console.log(`verify-profile: no Vision profile for ${email}`); return false; }
  await ensureVisionLocal(s, () => {}).catch(() => {});
  // ensure it is running (start via local API)
  let list = await j(`${localBase}/list`, { headers: LH });
  let run = (list?.profiles || []).find((p) => p.profile_id === profileId);
  let started = false;
  if (!run) {
    const r = await j(`${localBase}/start/${folderId}/${profileId}`, { headers: LH, method: 'POST' });
    if (!r || r.success === false) { console.log(`verify-profile: could not start ${email}: ${JSON.stringify(r).slice(0, 120)}`); return false; }
    started = true;
    for (let i = 0; i < 60; i++) {
      list = await j(`${localBase}/list`, { headers: LH });
      run = (list?.profiles || []).find((p) => p.profile_id === profileId);
      if (run && run.port) break;
      await new Promise((r2) => setTimeout(r2, 500));
    }
  }
  if (!run || !run.port) { console.log(`verify-profile: no CDP port for ${email}`); return false; }
  const port = run.port;

  // wait CDP
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })).ok; } catch {}
    if (!up) await new Promise((r2) => setTimeout(r2, 500));
  }
  if (!up) { console.log(`verify-profile: CDP did not come up on ${port}`); return false; }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const ctx = browser.contexts()[0];
    let page = ctx.pages().find((p) => /crowncoinscasino\.com/.test(p.url()));
    if (!page) page = await ctx.newPage();
    if (!/crowncoinscasino\.com/.test(page.url())) {
      await page.goto('https://crowncoinscasino.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
    const res = await page.evaluate(async () => {
      const out = {};
      out.webdriver = navigator.webdriver;
      out.chrome = typeof window.chrome !== 'undefined';
      out.platform = navigator.platform;
      out.languages = navigator.languages;
      out.language = navigator.language;
      out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      out.offset = new Date().getTimezoneOffset();
      out.screen = [screen.width, screen.height, window.devicePixelRatio];
      try {
        const gl = document.createElement('canvas').getContext('webgl');
        const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
        out.webgl = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl ? 'webgl-no-debug-ext' : null);
      } catch (e) { out.webgl = 'err'; }
      // Accept-Language echo (same-site fetch keeps the page context)
      try {
        const r = await fetch('https://crowncoinscasino.com/', { method: 'GET', cache: 'no-store' });
        out.fetchOk = r.ok;
      } catch { out.fetchOk = false; }
      // WebRTC public candidate (STUN). A leak shows the REAL ip, not the proxy exit ip.
      out.webrtc = await new Promise((resolve) => {
        try {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
          const ips = new Set();
          pc.onicecandidate = (e) => {
            if (!e.candidate) return;
            const m = String(e.candidate.candidate || '').match(/([0-9]{1,3}(?:\.[0-9]{1,3}){3})/);
            if (m) ips.add(m[1]);
          };
          pc.createDataChannel('x');
          pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {});
          setTimeout(() => { try { pc.close(); } catch {} resolve([...ips]); }, 2500);
        } catch { resolve([]); }
      });
      return out;
    });

    const gp = geoFor(state.proxy || (state.proxyDetails && state.proxy));
    const geo = gp?.geo || null;
    const checks = [];
    const add = (name, ok, got, want) => checks.push({ name, ok, got, want });

    add('navigator.webdriver === false', res.webdriver === false, res.webdriver, false);
    add('window.chrome present', res.chrome === true, res.chrome, true);
    add('platform windows', /win/i.test(res.platform || ''), res.platform, 'Win32');
    if (geo?.timezone) add('timezone matches proxy geo', res.timezone === geo.timezone, res.timezone, geo.timezone);
    if (geo?.countryCode) {
      const want = String(geo.countryCode).toUpperCase();
      // navigator.languages look like ["en-US","en"] → the REGION subtag must match the geo country code
      const okLang = (res.languages || []).some((l) => {
        const m = String(l).match(/[-_]([A-Za-z]{2})$/);
        return m && m[1].toUpperCase() === want;
      });
      add('navigator.languages region matches geo country', okLang, (res.languages || []).join(','), `*-${want}`);
    }
    if (geo?.query) {
      const leak = (res.webrtc || []).some((ip) => ip === geo.query);
      const foreign = (res.webrtc || []).filter((ip) => !ip.startsWith('192.168.') && !ip.startsWith('10.') && ip !== geo.query);
      add('WebRTC candidates: proxy exit ip present, no foreign public ip', leak && foreign.length === 0, JSON.stringify(res.webrtc), geo.query);
    }
    add('webgl renderer present', Boolean(res.webgl) && res.webgl !== 'err', String(res.webgl || '').slice(0, 60), 'renderer string');
    add('screen sane', Array.isArray(res.screen) && res.screen[0] >= 1024 && res.screen[1] >= 600, JSON.stringify(res.screen), '>=1024x600');

    const pass = checks.filter((c) => c.ok).length;
    const verdict = pass === checks.length;
    console.log(`\n=== verify-profile: ${email} ===`);
    console.log(`profile ${profileId} | port ${port} | proxy ${state.proxy || '?'} | geo ${geo ? `${geo.city}, ${geo.region} ${geo.countryCode} (${geo.query})` : '?'}`);
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}  [got ${JSON.stringify(c.got)}${c.want !== undefined ? `, want ${JSON.stringify(c.want)}` : ''}]`);
    console.log(`  → ${pass}/${checks.length} ${verdict ? 'OK' : 'MISMATCH'}`);

    // persist the baseline
    const out = path.join(ROOT, 'logs', 'verify-profile.jsonl');
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.appendFileSync(out, JSON.stringify({ ts: new Date().toISOString(), email, profileId, proxy: state.proxy, checks, verdict }) + '\n');
    } catch {}

    CHECKS.push({ email, verdict });
    return verdict;
  } finally {
    await browser.close().catch(() => {});
    if (started) {
      // stop what we started so the profile is left as we found it
      await j(`${localBase}/stop/${folderId}/${profileId}`, { headers: LH }).catch(() => {});
    }
  }
}

if (!emailArg && !verifyAll) {
  console.log('usage: node tools/verify-profile.mjs <email> | --all');
  process.exit(1);
}
let emails = [];
if (verifyAll) {
  // every account with a state file
  emails = fs.readdirSync(path.join(ROOT, 'state')).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
} else {
  emails = [emailArg];
}
let ok = true;
for (const em of emails) {
  const prof = await profileFor(em);
  if (!prof.profileId) continue;   // no profile for this account
  const v = await verifyOne(prof).catch((e) => { console.log(`verify-profile error (${em}): ${String(e.message || e).slice(0, 140)}`); return false; });
  if (!v) ok = false;
}
if (!CHECKS.length) { console.log('verify-profile: nothing verified'); process.exit(1); }
process.exit(ok ? 0 : 2);
