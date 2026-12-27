// Launch a NEW standalone Linken Sphere-style browser instance (fresh profile) with a CDP debug port.
// Doesn't touch sessions open in the Linken Sphere app.
// Usage: node ls-new-session.mjs [--port 9223] [--profile auto-1] [--fresh]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const port = String(getArg('--port', '9223'));
const profileName = getArg('--profile', 'auto-1');
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const PROFILES_DIR = path.join(ROOT, 'profiles');
fs.mkdirSync(PROFILES_DIR, { recursive: true });

const saved = path.join(ROOT, 'session-argv.json');
if (!fs.existsSync(saved)) {
  console.error('session-argv.json missing — run ls-debug-on.mjs once (or copy launch args from a session).');
  process.exit(1);
}
const { execPath, argv } = JSON.parse(fs.readFileSync(saved, 'utf8'));

const userDataDir = path.join(PROFILES_DIR, profileName);
if (args.includes('--fresh')) fs.rmSync(userDataDir, { recursive: true, force: true });
fs.mkdirSync(userDataDir, { recursive: true });

const sessionId = crypto.randomUUID();
const out = [];
for (const a of argv) {
  if (a.startsWith('--remote-debugging-port=')) continue;
  if (a.startsWith('--user-data-dir=')) { out.push(`--user-data-dir=${userDataDir}`); continue; }
  if (a.startsWith('--session-id=')) { out.push(`--session-id=${sessionId}`); continue; }
  if (a.startsWith('--session-manager-pid=')) continue;
  if (a.startsWith('--rnum=')) continue;
  if (a === '--restore-last-session') continue;
  out.push(a);
}
out.push(`--remote-debugging-port=${port}`);
const proxy = getArg('--proxy', '');
if (args.includes('--direct')) out.push('--no-proxy-server');
if (proxy) out.push(`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>');

console.log(`Launching fresh profile "${profileName}" on CDP port ${port}`);
const child = spawn(execPath, out, { detached: true, stdio: 'ignore', cwd: process.env.HOME });
child.unref();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60; i++) {
  await sleep(500);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const v = await r.json();
      console.log('CDP up:', v.Browser, '| pid:', child.pid, '| profile:', userDataDir);
      fs.writeFileSync(path.join(PROFILES_DIR, `${profileName}.json`), JSON.stringify({ sessionId, port, userDataDir, pid: child.pid }, null, 2));
      process.exit(0);
    }
  } catch {}
}
console.error('CDP did not come up on port', port);
process.exit(1);
