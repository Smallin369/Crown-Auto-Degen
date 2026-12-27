// Re-launch the Linken Sphere session's Chromium with --remote-debugging-port so Playwright can attach.
// Usage: node ls-debug-on.mjs [--session <uuid-prefix|session-id>] [--port 9222]
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const port = String(getArg('--port', '9222'));
const matchSession = getArg('--session', 'c5318d94');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** List argv of a pid via sysctl KERN_PROCARGS2 */
function argvOf(pid) {
  const py = `
import ctypes, ctypes.util, json, sys
libc = ctypes.CDLL(ctypes.util.find_library('c'))
pid = ${pid}
mib = (ctypes.c_int*3)(1, 49, pid)
size = ctypes.c_size_t(0)
libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0)
buf = ctypes.create_string_buffer(size.value)
libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0)
data = buf.raw[:size.value]
n = int.from_bytes(data[:4], 'little')
i = data.index(b'\\0', 4) + 1
while data[i] == 0: i += 1
argv = []
for _ in range(n):
    j = data.index(b'\\0', i)
    argv.append(data[i:j].decode('utf8','replace'))
    i = j + 1
print(json.dumps(argv))
`;
  return JSON.parse(execFileSync('python3', ['-c', py], { encoding: 'utf8' }));
}

const psOut = execFileSync('ps', ['-eo', 'pid,command'], { encoding: 'utf8' }).split('\n');
const candidates = [];
for (const line of psOut) {
  const m = line.trim().match(/^(\d+)\s+(.*)$/);
  if (!m) continue;
  const [, pid, cmd] = m;
  if (!/\/Helpers\/.*\/Contents\/MacOS\/Chromium(\s|$)/.test(cmd)) continue;
  if (!cmd.includes('--session-id=')) continue;
  if (matchSession && !cmd.includes(matchSession)) continue;
  candidates.push(Number(pid));
}
if (!candidates.length) {
  console.error(`No running Linken Sphere Chromium session matching "${matchSession}".`);
  process.exit(1);
}
const pid = candidates[0];
const argv = argvOf(pid);
const execPath = argv[0];
const rest = argv.slice(1).filter((a) => !a.startsWith('--remote-debugging-port'));
rest.push(`--remote-debugging-port=${port}`);

// Remember for later (restore without debug port, or inspect)
const argvFile = path.join(path.dirname(new URL(import.meta.url).pathname), 'session-argv.json');
fs.writeFileSync(argvFile, JSON.stringify({ execPath, argv: rest, pid }, null, 1));

console.log(`Stopping session browser pid ${pid} ...`);
process.kill(pid, 'SIGTERM');
for (let i = 0; i < 40; i++) {
  try {
    process.kill(pid, 0);
  } catch {
    break;
  }
  await sleep(250);
}
try {
  process.kill(pid, 'SIGKILL');
} catch {}

const userDataDir = (rest.find((a) => a.startsWith('--user-data-dir=')) || '').slice('--user-data-dir='.length);
for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
  try {
    fs.unlinkSync(path.join(userDataDir, f));
  } catch {}
}

console.log(`Launching with --remote-debugging-port=${port} ...`);
const child = spawn(execPath, rest, {
  detached: true,
  stdio: 'ignore',
  cwd: process.env.HOME,
});
child.unref();

let ok = false;
for (let i = 0; i < 60; i++) {
  await sleep(500);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const v = await r.json();
      console.log('CDP is up:', v.Browser);
      ok = true;
      break;
    }
  } catch {}
}
if (!ok) {
  console.error('Browser started but CDP endpoint did not respond. Check the LS window.');
  process.exit(1);
}
console.log('Done. Session pid now:', child.pid);
