#!/usr/bin/env node
// Stop every Vision profile that is currently running (closes all browser windows).
import { loadSettings, ensureVisionLocal } from '../lib/vision.mjs';
const s = loadSettings();
const base = s.vision.localBase, H = { 'X-Token': s.vision.token };
const j = async (u) => { const r = await fetch(u, { headers: H, signal: AbortSignal.timeout(8000) }); return r.json().catch(() => null); };
try {
  await ensureVisionLocal(s, (m) => console.log(m)).catch(() => {});
  for (let round = 0; round < 3; round++) {
    const l = await j(`${base}/list`).catch(() => null);
    const ps = (l && l.profiles) || [];
    if (!ps.length) break;
    for (const p of ps) await j(`${base}/stop/${p.folder_id}/${p.profile_id}`).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
  }
  const l = await j(`${base}/list`).catch(() => null);
  console.log('stopped all Vision profiles (remaining: ' + (((l && l.profiles) || []).length) + ')');
} catch (e) { console.log('stop-all-profiles err: ' + e.message); }
process.exit(0);
