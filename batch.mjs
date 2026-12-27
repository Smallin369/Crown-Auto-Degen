// Run N CrownCoins account creations IN PARALLEL, each in its own Vision profile,
// tiled side-by-side on screen (one panel per account).
// Usage: node batch.mjs [count]      (default: settings.batch.count or 3)
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSettings } from './lib/vision.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const settings = loadSettings();
const count = Number(process.argv[2] || settings.batch?.count || 3);
const proxies = (settings.proxy.list || []).map((p) => p.name);
const logsDir = path.join(ROOT, 'logs');
fs.mkdirSync(logsDir, { recursive: true });

let screen = 'unknown';
try { screen = execFileSync('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], { encoding: 'utf8' }).trim(); } catch {}
console.log(`Launching ${count} parallel account runs | screen=${screen} | proxies=${proxies.join(', ')}`);

const runs = [];
for (let i = 0; i < count; i++) {
  const proxy = proxies.length ? proxies[i % proxies.length] : '';
  const logFile = path.join(logsDir, `account-${i}.log`);
  const out = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'run-account.mjs'), '--slot', String(i), '--slots', String(count), '--proxy', proxy], {
    cwd: ROOT,
    env: { ...process.env, CC_NEW_NUMBER: '1' },
    stdio: ['ignore', out, out],
  });
  runs.push({ i, proxy, logFile, child, code: null });
  if (settings.batch?.staggerMs) await new Promise((r) => setTimeout(r, Number(settings.batch.staggerMs)));
  // tail the per-account log into this console
  const tail = setInterval(() => {
    try {
      const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      const fresh = lines.slice(runs[i].seen || 0);
      runs[i].seen = lines.length;
      for (const l of fresh) console.log(`[#${i}] ${l}`);
    } catch {}
  }, 1000);
  runs[i].tail = tail;
  child.on('exit', (c) => { runs[i].code = c; });
}

await Promise.all(runs.map((r) => new Promise((res) => {
  if (r.code !== null) return res();
  r.child.on('exit', () => res());
})));

await new Promise((r) => setTimeout(r, 1500));
for (const r of runs) clearInterval(r.tail);
console.log('\n=== batch summary ===');
for (const r of runs) {
  const log = fs.existsSync(r.logFile) ? fs.readFileSync(r.logFile, 'utf8') : '';
  const email = (log.match(/email=([^\s|]+)/) || [])[1] || '?';
  const goal = /GOAL reached/.test(log) ? 'GOAL ✅' : 'not finished ⚠️';
  console.log(`#${r.i} exit=${r.code} ${goal} email=${email} proxy=${r.proxy} log=${path.relative(ROOT, r.logFile)}`);
}
process.exit(runs.every((r) => r.code === 0) ? 0 : 2);
