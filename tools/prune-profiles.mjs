#!/usr/bin/env node
// List / prune Vision profiles in the configured folder (frees the plan's profile slots, e.g. "Billing error:
// You have reached the maximum number of profiles").
//
//   node tools/prune-profiles.mjs                 # list (age, running, account state)
//   node tools/prune-profiles.mjs --keep 4        # delete all but the NEWEST 4 (never the running ones)
//   node tools/prune-profiles.mjs --delete a@b.c  # delete one specific profile by name (email)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings } from '../lib/vision.mjs';
import { loadRunState } from '../lib/runstate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const s = loadSettings();
const H = { 'x-token': s.vision.token, 'content-type': 'application/json' };
const LH = { 'X-Token': s.vision.token };
const args = process.argv.slice(2);
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

const j = async (url, opt = {}) => {
  const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(15000) });
  return r.json().catch(() => null);
};

const folders = (await j(`${s.vision.apiBase}/folders`, { headers: H }))?.data || [];
const folder = folders.find((f) => f.folder_name === s.vision.folderName);
if (!folder) { console.log('folder not found: ' + s.vision.folderName); process.exit(1); }

let list = ((await j(`${s.vision.apiBase}/folders/${folder.id}/profiles`, { headers: H }))?.data?.items) || [];
let running = new Set();
try {
  const l = await j(`${s.vision.localBase}/list`, { headers: LH });
  running = new Set((l?.profiles || []).map((p) => p.profile_id));
} catch {}

const stateOf = (name) => {
  const st = loadRunState(name);
  return st ? (st.flags?.done ? 'DONE' : `active/${st.stage || '?'}`) : '-';
};
const show = () => {
  list = [...list].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  console.log(`${list.length} profiles in "${folder.folder_name}":`);
  for (const p of list) {
    console.log(`  ${String(p.created_at || '').slice(0, 16).padEnd(17)} ${String(p.profile_name).padEnd(44)} ${running.has(p.id) ? 'RUNNING' : '       '}  ${stateOf(p.profile_name)}`);
  }
};
const del = async (p) => {
  const r = await j(`${s.vision.apiBase}/folders/${folder.id}/profiles/${p.id}`, { method: 'DELETE', headers: H });
  console.log(`deleted "${p.profile_name}" ${r ? '' : '(no response)'}`);
};

if (arg('--delete')) {
  const p = list.find((x) => x.profile_name === arg('--delete'));
  if (!p) { console.log('not found: ' + arg('--delete')); process.exit(1); }
  await del(p);
} else if (arg('--keep')) {
  const keep = Math.max(0, Number(arg('--keep')) || 0);
  const sorted = [...list].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const keepIds = new Set(sorted.slice(0, keep).map((p) => p.id));
  const victims = sorted.slice(keep).filter((p) => !running.has(p.id));
  for (const p of victims) await del(p);
  if (!victims.length) console.log('nothing to delete');
}
show();
