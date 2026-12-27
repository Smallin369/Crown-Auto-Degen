// Close + delete the Vision profile for an account (used when a card declines → restart clean).
// usage: node tools/close-profile.mjs <email>
import { loadSettings, ensureVisionLocal } from '../lib/vision.mjs';
import { loadRunState } from '../lib/runstate.mjs';

const email = process.argv[2];
if (!email) { console.log('usage: close-profile.mjs <email>'); process.exit(1); }
const s = loadSettings();
await ensureVisionLocal(s, (m) => console.log(m)).catch(() => {});
const token = s.vision.token, localBase = s.vision.localBase, apiBase = s.vision.apiBase;
const H = { 'x-token': token, 'content-type': 'application/json' };
const LH = { 'X-Token': token };

const state = loadRunState(email) || {};
let folderId = state.folderId;
let profileId = state.profileId;

const j = async (url, opt) => { const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(12000) }); return r.json().catch(() => null); };

try {
  if (!folderId) {
    const fs = await j(`${apiBase}/folders`, { headers: H });
    folderId = (fs?.data || []).find((f) => f.folder_name === s.vision.folderName)?.id;
  }
  if (!profileId && folderId) {
    const ps = await j(`${apiBase}/folders/${folderId}/profiles`, { headers: H });
    profileId = (ps?.data?.items || []).find((p) => p.profile_name === email)?.id;
  }
  // stop if running
  const list = await j(`${localBase}/list`, { headers: LH });
  const run = (list?.profiles || []).find((p) => p.profile_id === profileId);
  if (run) {
    await j(`${localBase}/stop/${run.folder_id}/${run.profile_id}`, { headers: LH }).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
  }
  if (folderId && profileId) {
    await j(`${apiBase}/folders/${folderId}/profiles/${profileId}`, { method: 'DELETE', headers: H }).catch(() => {});
  }
  console.log('CLOSED', JSON.stringify({ email, profileId, wasRunning: Boolean(run) }));
} catch (e) {
  console.log('CLOSED ERR', e.message);
}
process.exit(0);
