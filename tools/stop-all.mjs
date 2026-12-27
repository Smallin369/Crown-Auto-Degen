#!/usr/bin/env node
// FULL STOP (what the GUI's STOP ALL button does):
//   1. kill the detached rebuy worker (so it can't fire/requeue anything)
//   2. clear the rebuy queue (SQLite + rebuy-queue.json)
//   3. kill any running flow children (resume.mjs / signup.mjs)
//   4. stop every running Vision profile (unless --keep-profiles)
//
//   node tools/stop-all.mjs [--keep-profiles]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeQueue, workerPid } from '../lib/rebuy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keepProfiles = process.argv.includes('--keep-profiles');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) worker first (a dying worker's child-exit handler would otherwise re-queue a retry)
try {
  const pid = workerPid();
  if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
} catch {}

// 2) clear the queue
writeQueue([]);

// 3) flow children (resume / signup)
const killByPattern = (src) => {
  try {
    if (process.platform === 'win32') {
      execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match '${src}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 8000, stdio: 'ignore' });
    } else {
      execFileSync('pkill', ['-f', src], { timeout: 4000, stdio: 'ignore' });
    }
  } catch {}
};
killByPattern('rebuy-worker\\.mjs');
killByPattern('resume\\.mjs');
killByPattern('signup\\.mjs');
try { fs.unlinkSync(path.join(ROOT, 'rebuy-worker.pid')); } catch {}

// 4) Vision profiles
if (!keepProfiles) {
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'tools', 'stop-all-profiles.mjs'), ...(process.argv.includes('--all') ? ['--all'] : [])], { timeout: 90000, stdio: 'pipe' });
  } catch {}
}

console.log('stopped' + (keepProfiles ? ' (profiles kept)' : '') + ': worker killed, queue cleared, flow children killed');
await sleep(150);
