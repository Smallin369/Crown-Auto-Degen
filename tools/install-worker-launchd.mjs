#!/usr/bin/env node
// Install / inspect / remove the launchd LaunchAgent that supervises the detach rebuy worker.
//
//   node tools/install-worker-launchd.mjs              # install + start (idempotent)
//   node tools/install-worker-launchd.mjs --status     # print state / pid / last exit
//   node tools/install-worker-launchd.mjs --uninstall   # bootout + remove the plist
//
// Why: the worker used to be respawned ONLY by scheduleRebuy(). When it died mid-queue
// (18:06 UTC on 2026-12-25) the queue entry sat there for ~3h with nothing to revive it.
// launchd restarts it on crash (KeepAlive.SuccessfulExit=false) and at login (RunAtLoad),
// while still letting it exit cleanly (exit 0) when the queue is empty.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LABEL = 'com.crowncoins.rebuy-worker';
const KEEP_LABEL = 'com.crowncoins.hud-keeper';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const KEEP_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${KEEP_LABEL}.plist`);
const LOG_DIR = path.join(ROOT, 'logs');
const args = process.argv.slice(2);
const uid = typeof process.getuid === 'function' ? process.getuid() : 501;

const NODE = process.execPath;                       // absolute path — launchd has no shell PATH
const WORKER = path.join(ROOT, 'rebuy-worker.mjs');
const DOMAIN = `gui/${uid}`;

function keeperPlist() {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${KEEP_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(NODE)}</string>
    <string>${esc(path.join(ROOT, 'tools', 'hud-keeper.mjs'))}</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(ROOT)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(path.join(LOG_DIR, 'hud-keeper.out.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(LOG_DIR, 'hud-keeper.err.log'))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(path.dirname(NODE))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>${esc(os.homedir())}</string>
  </dict>
</dict>
</plist>
`;
}

function plist() {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(NODE)}</string>
    <string>${esc(WORKER)}</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(ROOT)}</string>
  <key>RunAtLoad</key><true/>
  <!-- restart on crash/signal, but NOT after the clean idle exit (code 0) -->
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(path.join(LOG_DIR, 'rebuy-worker.out.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(LOG_DIR, 'rebuy-worker.err.log'))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(path.dirname(NODE))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>${esc(os.homedir())}</string>
  </dict>
</dict>
</plist>
`;
}

const run = (bin, a, opts = {}) => {
  try { return execFileSync(bin, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }); }
  catch (e) { return String((e.stdout || '') + (e.stderr || e.message || '')); }
};

const statusBlock = (label, plistPath, pidFile) => {
  const out = run('launchctl', ['print', `${DOMAIN}/${label}`]);
  const g = (re, d = '-') => (out.match(re) || [])[1] || d;
  console.log(`[${label}] plist ${fs.existsSync(plistPath) ? 'installed' : 'missing'} | state ${/state = (\w+)/.test(out) ? g(/state = (\w+)/) : 'not loaded'} | pid ${g(/pid = (\d+)/)} | last exit ${g(/last exit code = (\d+)/)}${pidFile ? ` | pidfile ${(() => { try { return fs.readFileSync(pidFile, 'utf8').trim(); } catch { return '-'; } })()}` : ''}`);
};
if (args.includes('--status')) {
  statusBlock(LABEL, PLIST, path.join(ROOT, 'rebuy-worker.pid'));
  statusBlock(KEEP_LABEL, KEEP_PLIST, path.join(ROOT, 'hud-keeper.pid'));
  process.exit(0);
}
if (false) {
  try {
    const pid = Number(fs.readFileSync(path.join(ROOT, 'rebuy-worker.pid'), 'utf8').trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch {}
    console.log(`worker pid file: ${pid} (${alive ? 'alive' : 'dead'})`);
  } catch { console.log('worker pid file: -'); }
  process.exit(0);
}

if (args.includes('--uninstall')) {
  console.log(run('launchctl', ['bootout', `${DOMAIN}/${LABEL}`]).trim());
  console.log(run('launchctl', ['bootout', `${DOMAIN}/${KEEP_LABEL}`]).trim());
  try { fs.unlinkSync(PLIST); } catch {}
  try { fs.unlinkSync(KEEP_PLIST); } catch {}
  console.log(`removed ${PLIST} + ${KEEP_PLIST}`);
  process.exit(0);
}

// install (idempotent)
fs.mkdirSync(path.dirname(PLIST), { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
run('launchctl', ['bootout', `${DOMAIN}/${LABEL}`]);       // ignore "not loaded"
fs.writeFileSync(PLIST, plist());
const out = run('launchctl', ['bootstrap', DOMAIN, PLIST]);
if (out && /error|Could not|failed/i.test(out)) {
  console.log('bootstrap failed: ' + out.trim().split('\n').slice(0, 3).join(' | '));
  process.exit(1);
}
run('launchctl', ['kickstart', '-k', `${DOMAIN}/${LABEL}`]);
// keeper agent too (HUD pill must stay present while Vision browsers are open)
run('launchctl', ['bootout', `${DOMAIN}/${KEEP_LABEL}`]);
fs.writeFileSync(KEEP_PLIST, keeperPlist());
const outK = run('launchctl', ['bootstrap', DOMAIN, KEEP_PLIST]);
if (outK && /error|Could not|failed/i.test(outK)) console.log('keeper bootstrap failed: ' + outK.trim().split('\n').slice(0, 2).join(' | '));
run('launchctl', ['kickstart', '-k', `${DOMAIN}/${KEEP_LABEL}`]);
console.log(`installed ${PLIST}`);
console.log(`installed ${KEEP_PLIST}`);
console.log(`node: ${NODE}`);
console.log(`worker: ${WORKER}`);
console.log(`logs: ${path.join(LOG_DIR, 'rebuy-worker.{out,err}.log')} (+ logs/rebuy.log)`);
console.log('status: node tools/install-worker-launchd.mjs --status');
