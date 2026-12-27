#!/usr/bin/env node
// Stop + start a Vision profile again (fresh browser + fresh proxy connections) for an account email.
// usage: node tools/restart-profile.mjs <email> [--switch-proxy]
//   --switch-proxy (or CC_SWITCH_PROXY=1): re-point the profile at the next healthy proxy from settings
import { loadSettings, ensureVisionLocal, proxyGeo, buildFingerprint } from '../lib/vision.mjs';
import { loadRunState, saveRunState } from '../lib/runstate.mjs';
import fs from 'node:fs';
import path from 'node:path';

const email = process.argv[2];
const switchProxy = process.argv.includes('--switch-proxy') || process.env.CC_SWITCH_PROXY === '1';
if (!email) { console.log('usage: restart-profile.mjs <email> [--switch-proxy]'); process.exit(1); }
const s = loadSettings();
await ensureVisionLocal(s, (m) => console.log(m)).catch(() => {});
const token = s.vision.token, localBase = s.vision.localBase, apiBase = s.vision.apiBase;
const H = { 'x-token': token, 'content-type': 'application/json' };
const LH = { 'X-Token': token };
const state = loadRunState(email) || {};
let folderId = state.folderId, profileId = state.profileId;
const j = async (url, opt) => { const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(15000) }); return r.json().catch(() => null); };
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const statusPath = path.join(ROOT, 'proxy-status.json');
const loadStatus = () => { try { return JSON.parse(fs.readFileSync(statusPath, 'utf8')) || {}; } catch { return {}; } };

try {
  if (!folderId) {
    const fs1 = await j(`${apiBase}/folders`, { headers: H });
    folderId = (fs1?.data || []).find((f) => f.folder_name === s.vision.folderName)?.id;
  }
  if (!profileId && folderId) {
    const ps = await j(`${apiBase}/folders/${folderId}/profiles`, { headers: H });
    profileId = (ps?.data?.items || []).find((p) => p.profile_name === email)?.id;
  }
  if (!folderId || !profileId) { console.log('RESTART ERR no profile for ' + email); process.exit(0); }

  // ---- optional: switch to another proxy from the list ----
  if (switchProxy) {
    const prof = (await j(`${apiBase}/folders/${folderId}/profiles/${profileId}`, { headers: H }))?.data;
    const proxies = (await j(`${apiBase}/folders/${folderId}/proxies`, { headers: H }))?.data || [];
    const cur = proxies.find((p) => p.id === prof?.proxy_id);
    const list = s.proxy?.list || [];
    const st = loadStatus();
    const now = Date.now();
    const healthy = (n) => !(st[n] && st[n].bad && now - st[n].bad < 2 * 3600 * 1000);
    // find current proxy name in the list
    let curIdx = list.findIndex((p) => cur && p.host === cur.proxy_ip && String(p.username || '') === String(cur.proxy_username || ''));
    if (curIdx < 0 && prof) curIdx = list.findIndex((p) => p.name === state.proxy);
    const cands = [];
    for (let k = 1; k <= list.length; k++) { const p = list[(Math.max(0, curIdx) + k) % list.length]; if (p && (!cur || p.host !== cur.proxy_ip || String(p.username || '') !== String(cur.proxy_username || ''))) cands.push(p); }
    cands.sort((a, b) => (healthy(b.name) ? 1 : 0) - (healthy(a.name) ? 1 : 0) || (st[a.name]?.lat ?? 99) - (st[b.name]?.lat ?? 99));
    // health-check candidates (curl via SOCKS, 6s) — dead ones are skipped & marked bad
    const { execFileSync } = await import('node:child_process');
    let next = null;
    const tested = [];
    for (const c of cands) {
      try {
        const out = execFileSync('curl', ['-s', '-m', '6', '--socks5-hostname', `${c.host}:${c.port}`, '-U', `${c.username || ''}:${c.password || ''}`, 'https://api.ipify.org', '-w', '|%{time_total}'], { encoding: 'utf8', timeout: 8000 });
        const [ip, tm] = out.split('|');
        if (ip && /\./.test(ip)) { tested.push({ c, t: Number(tm) || 99 }); continue; }
      } catch {}
      st[c.name] = { ...(st[c.name] || {}), bad: Date.now(), msg: 'curl health check failed' };
    }
    try { fs.writeFileSync(statusPath, JSON.stringify(st, null, 2)); } catch {}
    tested.sort((a, b) => a.t - b.t);
    next = tested.length ? tested[0].c : cands[0];
    if (next) console.log(`health-tested proxies: ${tested.map((x) => `${x.c.name}(${x.t.toFixed(1)}s)`).join(', ') || '(none alive — trying ' + next.name + ')'}`);
    if (next) {
      // find-or-create the cloud proxy for a candidate. The cloud POST body is { proxies: [...] } (a bare
      // array is rejected → that was the silent "could not create cloud proxy" bug). Errors are logged.
      let proxyCache = proxies;
      const ensureCloudProxy = async (c) => {
        const match = (list) =>
          list.find((p) => p.proxy_ip === c.host && p.proxy_port === c.port && (!c.username || p.proxy_username === c.username)) ||
          list.find((p) => p.proxy_name === c.name);
        let cp = match(proxyCache);
        if (cp) return { cp };
        proxyCache = ((await j(`${apiBase}/folders/${folderId}/proxies`, { headers: H }))?.data) || proxyCache;  // refresh once
        cp = match(proxyCache);
        if (cp) return { cp };
        const made = await j(`${apiBase}/folders/${folderId}/proxies`, {
          method: 'POST',
          headers: H,
          body: JSON.stringify({
            proxies: [{
              proxy_name: c.name,
              proxy_type: c.type || 'SOCKS5',
              proxy_ip: c.host,
              proxy_port: Number(c.port),
              proxy_username: c.username,
              proxy_password: c.password,
            }],
          }),
        });
        const d = made && made.data;
        cp = Array.isArray(d) ? d[0] : d;
        if (!cp) return { cp: null, err: JSON.stringify(made).slice(0, 300) };
        proxyCache = [...proxyCache, cp];
        return { cp };
      };
      const putProxy = async (cp, c, g) => {
        // the cloud PUT needs the whole profile payload — sending only {proxy_id} returns 400 "missing field profile_name"
        // when the proxy changes, the notes + fingerprint must follow the NEW proxy geo (timezone/city/lang),
        // otherwise the browser fingerprint no longer matches the IP.
        let notes = prof?.profile_notes || '';
        let fingerprint = prof?.fingerprint || null;
        if (g) {
          notes = (s.profile?.notesTemplate || 'CrownCoins | {city}, {region} US | {proxyName} | {ip}')
            .replace(/\{email\}/g, email)
            .replace(/\{proxyName\}/g, c.name)
            .replace(/\{city\}/g, g.city || '')
            .replace(/\{region\}/g, g.region || '')
            .replace(/\{country\}/g, g.countryCode || 'US')
            .replace(/\{ip\}/g, g.query || '');
          try { fingerprint = buildFingerprint(s, g, email); } catch (e) { console.log('fingerprint rebuild failed: ' + String(e.message || e).slice(0, 100)); }
        }
        const payload = {
          profile_name: prof?.profile_name || email,
          profile_notes: notes,
          profile_tags: prof?.profile_tags || [],
          browser: prof?.browser || 'chrome',
          platform: prof?.platform || 'windows',
          proxy_id: cp.id,
          ...(fingerprint ? { fingerprint } : {}),
        };
        const up = await j(`${apiBase}/folders/${folderId}/profiles/${profileId}`, { method: 'PUT', headers: H, body: JSON.stringify(payload) });
        return up && !up.error && up.data ? { ok: true } : { ok: false, err: JSON.stringify(up).slice(0, 200) };
      };
      // try the candidates in order (fastest healthy first) — one bad proxy must not block the switch
      const ordered = tested.length ? tested.map((x) => x.c) : cands;
      let switched = false;
      const errs = [];
      for (const c of ordered) {
        const r = await ensureCloudProxy(c);
        if (!r.cp) { errs.push(`${c.name}: create failed ${r.err || ''}`.trim()); continue; }
        let g = null;
        try { g = proxyGeo(c); } catch {}
        const u = await putProxy(r.cp, c, g);
        if (!u.ok) { errs.push(`${c.name}: update failed ${u.err || ''}`.trim()); continue; }
        console.log(`SWITCHED PROXY: ${cur ? cur.proxy_name : '?'} → ${c.name} (${c.host})`);
        switched = true;
        // persist the new proxy in the account's run state — otherwise the next resume re-binds the OLD proxy (rebind)
        if (g) {
          saveRunState(email, { proxy: c.name, ip: g.query, city: g.city, region: g.region, timezone: g.timezone });
          console.log(`STATE proxy → ${c.name} (${g.query || '?'} ${g.city || '?'}, ${g.region || '?'})`);
        } else {
          saveRunState(email, { proxy: c.name });
          console.log('STATE proxy → ' + c.name + ' (geo lookup failed)');
        }
        break;
      }
      if (!switched) console.log('PROXY SWITCH ERR: no candidate could be bound — ' + (errs.slice(0, 4).join(' | ') || 'no candidates'));
    } else console.log('PROXY SWITCH skipped: no other proxy in the list');
  }

  const isRunning = async () => {
    const l = await j(`${localBase}/list`, { headers: LH }).catch(() => null);
    return Boolean((l?.profiles || []).find((p) => p.profile_id === profileId));
  };
  if (await isRunning()) {
    const l = await j(`${localBase}/list`, { headers: LH });
    const run = (l?.profiles || []).find((p) => p.profile_id === profileId);
    await j(`${localBase}/stop/${run.folder_id}/${run.profile_id}`, { headers: LH }).catch(() => {});
    for (let i = 0; i < 30 && (await isRunning()); i++) await new Promise((r) => setTimeout(r, 500));
    await new Promise((r) => setTimeout(r, 1200));
  }
  const st = await j(`${localBase}/start/${folderId}/${profileId}`, { headers: LH });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await new Promise((r) => setTimeout(r, 500)); up = await isRunning(); }
  let port = st?.port;
  if (up) { const l = await j(`${localBase}/list`, { headers: LH }); port = (l?.profiles || []).find((p) => p.profile_id === profileId)?.port || port; }
  console.log('RESTARTED', JSON.stringify({ email, port, ok: Boolean(up), success: st?.success }));
} catch (e) {
  console.log('RESTART ERR ' + e.message);
}
process.exit(0);
