#!/usr/bin/env node
// Stop the automation's Vision profiles (the ones started via the Vision local API — they carry a CDP `port`).
// A profile you opened BY HAND in the Vision app has `port: null` and is LEFT ALONE, so STOP/restart never closes
// your manual session. Pass --all to close absolutely every running profile.
import { loadSettings, ensureVisionLocal } from '../lib/vision.mjs';
const s = loadSettings();
const base = s.vision.localBase, H = { 'X-Token': s.vision.token };
const j = async (u) => { const r = await fetch(u, { headers: H, signal: AbortSignal.timeout(8000) }); return r.json().catch(() => null); };
try {
  await ensureVisionLocal(s, (m) => console.log(m)).catch(() => {});
  const all = process.argv.includes('--all');
  for (let round = 0; round < 3; round++) {
    const l = await j(`${base}/list`).catch(() => null);
    const ps = (l && l.profiles) || [];
    const jobs = ps.filter((p) => all || p.port != null);   // port == null → opened by hand → leave it
    if (!jobs.length) break;
    for (const p of jobs) await j(`${base}/stop/${p.folder_id}/${p.profile_id}`).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
  }
  const l = await j(`${base}/list`).catch(() => null);
  const left = (l && l.profiles) || [];
  console.log('stopped automation Vision profiles (' + left.length + ' left running' + (left.every((p) => p.port == null) ? ' — manual only' : '') + ')');
} catch (e) { console.log('stop-all-profiles err: ' + e.message); }
process.exit(0);
