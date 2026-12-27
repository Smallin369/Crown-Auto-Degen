#!/usr/bin/env node
// CLI START button (no GUI needed): launch N signup sessions in parallel — a fresh ZeroFraud mailbox per slot,
// details/proxies read from ui-state.json (+ settings.json), the verification link auto-fed to each signup.
//
//   node tools/start-sessions.mjs            # slots = ui-state.quantity
//   node tools/start-sessions.mjs --slots 4 --tile 1
//   node tools/start-sessions.mjs --no-tile  # don't tile windows
//
// Everything else (worker, HUD keeper) is started automatically.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as zf from '../lib/zerofraud.mjs';
import { ensureWorker } from '../lib/rebuy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };

const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'settings.json'), 'utf8'));
const ui = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'ui-state.json'), 'utf8')); } catch { return {}; } })();
const slots = Number(arg('--slots', ui.quantity || 1)) || 1;
const tile = args.includes('--no-tile') ? '0' : String(arg('--tile', '1'));

// ---- proxies: parse the ui-state proxies box exactly like ui.swift parseProxyLines ----
function parseProxyLines(text) {
  const out = [];
  const usedNames = {};
  const seenKeys = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let name = '';
    if (line.includes('|')) { const i = line.indexOf('|'); name = line.slice(0, i).trim(); line = line.slice(i + 1).trim(); }
    line = line.replace(/^(socks5h?|socks4|https?):\/\//i, '');
    let host = '', user = '', pass = '', port = 1080;
    if (line.includes('@')) {
      const at = line.indexOf('@');
      const creds = line.slice(0, at), hp = line.slice(at + 1);
      const ci = creds.indexOf(':');
      user = ci < 0 ? creds : creds.slice(0, ci);
      if (ci >= 0) pass = creds.slice(ci + 1);
      const hparts = hp.split(':');
      host = hparts[0] || '';
      if (hparts[1]) port = Number(hparts[1]) || port;
    } else {
      const parts = line.split(':');
      if (parts.length < 2) continue;
      host = parts[0]; port = Number(parts[1]) || 1080;
      if (parts.length >= 3) user = parts[2];
      if (parts.length >= 4) pass = parts[3];
    }
    if (!host) continue;
    const key = `${host}:${port}:${user}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!name) {
      const m = user.match(/session-([0-9a-fA-F]+)/);
      name = m ? 'bt-' + m[1].slice(0, 8).toLowerCase() : host;
    }
    usedNames[name] = (usedNames[name] || 0) + 1;
    if (usedNames[name] > 1) name = `${name}#${usedNames[name]}`;
    const p = { name, type: 'SOCKS5', host, port };
    if (user) p.username = user;
    if (pass) p.password = pass;
    out.push(p);
  }
  return out;
}
let proxies = parseProxyLines(ui.proxies);
if (!proxies.length) proxies = settings.proxy?.list || [];
if (proxies.length) {
  // same as ui.swift saveProxiesToSettings: the GUI/CLI proxies box is the source of truth
  settings.proxy = { ...(settings.proxy || {}), list: proxies, rotate: false, active: proxies[0].name };
  fs.writeFileSync(path.join(ROOT, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
}
if (!proxies.length) { console.error('no proxies in ui-state.proxies or settings.proxy.list'); process.exit(1); }

// ---- details template from ui-state (same shape as ui.swift detailsJSON) ----
const baseDetails = {
  firstName: ui.firstName || 'John',
  lastName: ui.lastName || 'Test',
  title: String(ui.title || 'Mr').replace(/\./g, ''),
  dobMonth: ui.dobMonth || '04', dobDay: ui.dobDay || '03', dobYear: ui.dobYear || '2001',
  password: ui.password || 'Huat@8888!',
  street: ui.street || '123 Main St', city: ui.city || 'Austin',
  state: ui.state || 'TX', zip: ui.zip || '78701', country: ui.country || 'US',
  phone: '',
};

fs.mkdirSync(path.join(ROOT, 'logs'), { recursive: true });
try { ensureWorker(); } catch {}                     // also starts the HUD keeper
console.log(`START ${slots} session(s) | tile=${tile} | proxies=${proxies.length}`);

const children = [];
for (let i = 0; i < slots; i++) {
  let email = '';
  try { email = (await zf.quickMailbox(settings)).address || ''; } catch (e) { console.error(`slot ${i}: zerofraud mailbox failed: ${e.message}`); }
  if (!email) { console.error(`slot ${i}: no mailbox — skipped`); continue; }
  const proxy = proxies[i % proxies.length].name;
  const details = JSON.stringify({ ...baseDetails, email });
  const logFile = path.join(ROOT, 'logs', `slot-${i}.log`);
  const outFd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'signup.mjs'), '--details', details, '--proxy', proxy, '--slot', String(i), '--slots', String(slots), '--tile', tile, '--keep-open', ui.keep === false ? '0' : '1'], {
    cwd: ROOT,
    env: { ...process.env, CC_NEW_NUMBER: '1', CC_MANUAL_ADDRESS: '0', CC_CARD_BILLING: ui.useCardBilling === false ? '0' : '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  console.log(`slot ${i} → ${email} | proxy ${proxy} | log logs/slot-${i}.log`);
  let buf = '', linkAsked = false;
  const onLine = (line) => {
    if (!line.trim()) return;
    console.log(`[#${i}] ${line}`);
    try { fs.appendFileSync(logFile, line + '\n'); } catch {}
    if (line.includes('@@NEED_LINK@@') && !linkAsked) {
      linkAsked = true;
      // auto-fetch the verification link from ZeroFraud and feed it to signup's stdin (what the GUI does)
      zf.waitForConfirmationLink(settings, email, { timeoutMs: 150000 })
        .then((link) => { try { child.stdin.write(link + '\n'); console.log(`[#${i}] zerofraud link delivered`); } catch {} })
        .catch((e) => console.log(`[#${i}] zerofraud link failed: ${String(e.message || e).slice(0, 100)}`));
    }
  };
  const onData = (d) => {
    buf += String(d);
    let k;
    while ((k = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, k).trim(); buf = buf.slice(k + 1); onLine(l); }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  children.push({ i, email, child, logFile });
}

let failed = 0;
await Promise.all(children.map((c) => new Promise((res) => c.child.on('exit', (code) => { console.log(`slot ${c.i} exited code=${code}`); if (code !== 0) failed++; res(); }))));
console.log(`done — ${children.length - failed}/${children.length} exited 0`);
process.exit(failed ? 2 : 0);
