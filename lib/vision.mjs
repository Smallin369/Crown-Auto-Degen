// Vision antidetect browser control: cloud API (profiles/proxies/folders) + local API (start/stop/CDP port)
// + fingerprint builder that matches the proxy's geo IP.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.dirname(HERE);
const SETTINGS_PATH = path.join(ROOT, 'settings.json');
const TEMPLATE_PATH = path.join(ROOT, 'fingerprint-template.json');
const GEO_CACHE_PATH = path.join(ROOT, 'geo-cache.json');

export function loadSettings() {
  return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
}
export function saveSettings(s) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2));
}

// ---------------- deterministic RNG per account ----------------
function hashSeed(str) {
  const h = crypto.createHash('sha256').update(String(str)).digest();
  return h.readUInt32BE(0);
}
export function rngFor(seedStr) {
  let a = hashSeed(seedStr);
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length) % arr.length];

// ---------------- cloud API ----------------
function makeApi(settings) {
  const base = settings.vision.apiBase;
  const token = settings.vision.token;
  async function call(method, p, body) {
    const r = await fetch(base + p, {
      method,
      headers: { 'x-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    if (!r.ok) throw new Error(`Vision API ${method} ${p} -> ${r.status}: ${typeof json === 'string' ? json : JSON.stringify(json).slice(0, 300)}`);
    return json;
  }
  return {
    call,
    async folders() { return (await call('GET', '/folders')).data || []; },
    async createFolder(name, icon = 'Cloud', color = '#e5ab00') {
      return (await call('POST', '/folders', { folder_name: name, folder_icon: icon, folder_color: color })).data;
    },
    async proxies(folderId) { return (await call('GET', `/folders/${folderId}/proxies`)).data || []; },
    async createProxies(folderId, proxies) { return (await call('POST', `/folders/${folderId}/proxies`, { proxies })).data || []; },
    async profiles(folderId) { return (await call('GET', `/folders/${folderId}/profiles`)).data?.items || []; },
    async profile(folderId, profileId) { return (await call('GET', `/folders/${folderId}/profiles/${profileId}`)).data; },
    async createProfile(folderId, payload) { return (await call('POST', `/folders/${folderId}/profiles`, payload)).data; },
    async updateProfile(folderId, profileId, payload) { return (await call('PUT', `/folders/${folderId}/profiles/${profileId}`, payload)).data; },
    async deleteProfile(folderId, profileId) { return call('DELETE', `/folders/${folderId}/profiles/${profileId}`); },
    async tags(folderId) { return (await call('GET', `/folders/${folderId}/tags`)).data || []; },
    async createTags(folderId, names) { return (await call('POST', `/folders/${folderId}/tags`, { tags: names })).data || []; },
  };
}

// ---------------- local API (start/stop/list) ----------------
function makeLocal(settings) {
  const base = settings.vision.localBase;
  const token = settings.vision.token;
  async function call(method, p, body) {
    const opt = { method, headers: { 'X-Token': token } };
    if (body !== undefined) { opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const r = await fetch(base + p, opt);
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!r.ok) throw new Error(`Vision local API ${method} ${p} -> ${r.status}: ${text.slice(0, 200)}`);
    return json;
  }
  return {
    // args (optional): extra browser flags, e.g. ['--window-position=0,0','--window-size=960,540'] → POST /start { args }
    async start(folderId, profileId, args) {
      return Array.isArray(args) && args.length
        ? call('POST', `/start/${folderId}/${profileId}`, { args })
        : call('GET', `/start/${folderId}/${profileId}`);
    },
    async stop(folderId, profileId) { return call('GET', `/stop/${folderId}/${profileId}`); },
    async list() { return (await call('GET', '/list')).profiles || []; },
  };
}

// ---------------- proxy geo (through the proxy itself) ----------------
export function proxyGeo(proxy) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(GEO_CACHE_PATH, 'utf8')); } catch {}
  const key = `${proxy.host}:${proxy.port}:${proxy.username}`;
  if (cache[key]) return cache[key];
  const out = execFileSync(
    'curl',
    ['-s', '-m', '20', '--socks5-hostname', `${proxy.host}:${proxy.port}`, '-U', `${proxy.username}:${proxy.password}`,
      'http://ip-api.com/json/?fields=status,country,countryCode,region,regionName,city,zip,lat,lon,timezone,isp,org,as,query'],
    { encoding: 'utf8' }
  );
  const geo = JSON.parse(out);
  if (geo.status !== 'success') throw new Error('Proxy geo lookup failed: ' + out.slice(0, 200));
  cache[key] = geo;
  fs.writeFileSync(GEO_CACHE_PATH, JSON.stringify(cache, null, 2));
  return geo;
}

export function languagesForCountry(code) {
  const map = {
    US: ['en-US', 'en'], CA: ['en-CA', 'en', 'fr-CA'], GB: ['en-GB', 'en'], AU: ['en-AU', 'en'],
    DE: ['de-DE', 'de', 'en'], FR: ['fr-FR', 'fr', 'en'], NL: ['nl-NL', 'nl', 'en'], IE: ['en-IE', 'en'],
  };
  return map[(code || '').toUpperCase()] || ['en-US', 'en'];
}

// ---------------- fingerprint builder ----------------
export function buildFingerprint(settings, geo, seedStr) {
  const tpl = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
  const fp = structuredClone(tpl);
  const sp = settings.spoof;
  const rng = rngFor(seedStr);

  // platform / os
  fp.os = (sp.platform || 'Windows').toLowerCase().replace('macos', 'macos');
  if (sp.browserMajor) fp.major = sp.browserMajor;

  // timezone + language from proxy geo
  const tz = sp.timezone === 'proxy' ? geo.timezone : sp.timezone;
  if (tz) fp.navigator.timezone = tz;
  if (sp.language === 'proxy') {
    const langs = languagesForCountry(geo.countryCode);
    fp.navigator.language = langs[0];
    fp.navigator.languages = langs;
  } else if (sp.language) {
    fp.navigator.language = sp.language;
    fp.navigator.languages = sp.availableLanguages || [sp.language];
  }

  // geolocation from proxy geo
  if (sp.geolocation === 'proxy') {
    fp.geolocation = {
      latitude: geo.lat, longitude: geo.lon, accuracy: 50,
      city: geo.city, region: geo.region, country: geo.countryCode,
    };
  } else if (sp.geolocation) {
    fp.geolocation = sp.geolocation;
  }

  // hardware
  if (Array.isArray(sp.screens) && sp.screens.length) {
    const s = pick(rng, sp.screens);
    const taskbar = 40;
    fp.screen = {
      width: s.width, height: s.height, pixel_ratio: s.pixel_ratio || 1,
      avail_width: s.width, avail_height: s.height - taskbar, avail_top: 0, avail_left: 40,
      color_depth: 24, pixel_depth: 24,
    };
  }
  fp.navigator.hardware_concurrency = pick(rng, sp.hardware_concurrency || [8]);
  fp.navigator.device_memory = pick(rng, sp.device_memory || [8]);

  // fingerprinting protections
  fp.webrtc_pref = sp.webrtc_pref || 'auto';
  const noise = sp.noise_amount ?? 0.1;
  const pref = (v) => (v === 'noise' ? { noise } : v || 'real');
  fp.canvas_pref = pref(sp.canvas_pref);
  fp.webgl_pref = pref(sp.webgl_pref);
  fp.audio_pref = sp.audio_pref ?? 0.1;
  fp.media_devices = sp.media_devices || null;
  fp.webcam = sp.webcam || fp.webcam;

  // GPU
  if (Array.isArray(sp.gpus) && sp.gpus.length) {
    const g = pick(rng, sp.gpus);
    fp.webgl.unmasked_vendor = g.vendor;
    fp.webgl.unmasked_renderer = g.renderer;
    if (fp.webgpu && g.webgpu_vendor) fp.webgpu.vendor = g.webgpu_vendor;
    if (fp.webgpu && g.webgpu_architecture) fp.webgpu.architecture = g.webgpu_architecture;
  }

  // client hints
  if (fp.hints) {
    fp.hints.platform = sp.platform === 'MacOS' ? 'macOS' : sp.platform || 'Windows';
    if (sp.windows_platform_version) fp.hints.platform_version = sp.windows_platform_version;
  }

  // crc: let Vision recompute? keep template's crc value; API stores what we send.
  return fp;
}

// ---------------- high-level helpers ----------------
export async function ensureSetup(settings, { proxyName } = {}) {
  const api = makeApi(settings);
  const local = makeLocal(settings);
  const folderName = settings.vision.folderName;

  const folders = await api.folders();
  let folder = folders.find((f) => f.folder_name === folderName);
  if (!folder) folder = await api.createFolder(folderName, settings.vision.folderIcon, settings.vision.folderColor);

  // pick proxy: explicit name → rotating pointer (rotatePerAccount) → active → first
  let proxy = null;
  if (proxyName) {
    proxy = settings.proxy.list.find((p) => p.name === proxyName) || null;
    // tolerate a bare host name when several credentials share that host (e.g. bottingtools sessions)
    if (!proxy) proxy = settings.proxy.list.find((p) => p.host === proxyName) || null;
  }
  if (!proxy && settings.proxy?.rotatePerAccount) proxy = nextRotatingProxy(settings);
  if (!proxy && settings.proxy?.active) proxy = settings.proxy.list.find((p) => p.name === settings.proxy.active) || null;
  if (!proxy) proxy = settings.proxy.list[0];
  if (!proxy) throw new Error('no proxies configured in settings.proxy.list');

  const existingProxies = await api.proxies(folder.id);
  let cloudProxy = existingProxies.find(
    (p) => p.proxy_ip === proxy.host && p.proxy_port === proxy.port && (!proxy.username || p.proxy_username === proxy.username)
  );
  if (!cloudProxy) {
    const created = await api.createProxies(folder.id, [{
      proxy_name: `${proxy.name}`,
      proxy_type: proxy.type || 'SOCKS5',
      proxy_ip: proxy.host,
      proxy_port: proxy.port,
      proxy_username: proxy.username,
      proxy_password: proxy.password,
    }]);
    cloudProxy = created[0];
  }

  return { api, local, folder, proxy, cloudProxy };
}

function fillTemplate(tpl, vars) {
  return (tpl || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
}

/** Find or create the Vision profile for an account email, with fingerprint matched to the proxy geo. */
export async function ensureProfileForAccount(settings, email, { proxyName, rebind } = {}) {
  const { api, local, folder, proxy, cloudProxy } = await ensureSetup(settings, { proxyName });
  const geo = proxyGeo(proxy);

  // ensure labels/tags exist
  const wantedTags = settings.profile?.tags || [];
  let tagIds = [];
  if (wantedTags.length) {
    const have = await api.tags(folder.id);
    const missing = wantedTags.filter((n) => !have.some((t) => t.tag_name === n));
    if (missing.length) await api.createTags(folder.id, missing);
    const all = await api.tags(folder.id);
    tagIds = wantedTags.map((n) => all.find((t) => t.tag_name === n)?.id).filter(Boolean);
  }

  const profiles = await api.profiles(folder.id);
  let prof = profiles.find((p) => p.profile_name === email);
  if (!prof) {
    const fp = buildFingerprint(settings, geo, email);
    const vars = {
      email, proxyName: proxy.name, city: geo.city, region: geo.region, country: geo.countryCode, ip: geo.query,
    };
    const createPayload = {
      profile_name: fillTemplate(settings.profile.nameTemplate || '{email}', vars),
      profile_notes: fillTemplate(settings.profile.notesTemplate || '', vars),
      profile_tags: tagIds,
      browser: 'Chrome',
      platform: settings.spoof.platform || 'Windows',
      proxy_id: cloudProxy.id,
      fingerprint: fp,
    };
    try {
      prof = await api.createProfile(folder.id, createPayload);
    } catch (e) {
      const msg = String(e.message || e);
      if (!/maximum number of profiles/i.test(msg)) throw e;
      // Vision plan profile limit reached (e.g. 25): free slots by deleting the OLDEST profiles of this folder that
      // are not running, then retry (covers "session DONE — window stays open" piling up over days).
      console.log('Vision profile limit reached — pruning the oldest idle profiles …');
      const all = await api.profiles(folder.id);
      let runningIds = new Set();
      try { runningIds = new Set((await api.local.list()).profiles.map((p) => p.profile_id)); } catch {}
      const candidates = all
        .filter((p) => !runningIds.has(p.id) && p.profile_name !== email)
        .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
      const need = Math.min(Math.max(1, 3), candidates.length);
      for (const c of candidates.slice(0, need)) {
        await api.deleteProfile(folder.id, c.id).catch(() => {});
        console.log(`  pruned Vision profile "${c.profile_name}" (${String(c.created_at || '').slice(0, 16)})`);
      }
      if (!need) throw e;
      prof = await api.createProfile(folder.id, createPayload);
    }
    console.log(`Created Vision profile "${prof.profile_name}" (${prof.id}) in folder "${folder.folder_name}"`);
  } else {
    console.log(`Reusing Vision profile "${prof.profile_name}" (${prof.id})`);
    // failover: re-point an existing profile at a different proxy (e.g. the old credential died)
    // NOTE: the Vision cloud PUT needs the WHOLE profile payload (proxy_id alone -> 400 missing field profile_name)
    if (rebind && cloudProxy && prof.proxy_id !== cloudProxy.id) {
      try {
        const vars = { email, proxyName: proxy.name, city: geo.city, region: geo.region, country: geo.countryCode, ip: geo.query };
        const payload = {
          profile_name: prof.profile_name,
          profile_notes: fillTemplate(settings.profile.notesTemplate || '', vars) || prof.profile_notes || '',
          profile_tags: prof.profile_tags || [],
          browser: prof.browser || 'chrome',
          platform: prof.platform || 'windows',
          proxy_id: cloudProxy.id,
          ...(prof.fingerprint ? { fingerprint: prof.fingerprint } : {}),
        };
        await api.updateProfile(folder.id, prof.id, payload);
        prof = { ...prof, proxy_id: cloudProxy.id, proxy: cloudProxy, profile_notes: payload.profile_notes };
        console.log(`Re-bound profile to proxy ${proxy.name} (${proxy.host}:${proxy.port})`);
      } catch (e) { console.log('rebind proxy failed: ' + String(e.message || e).slice(0, 140)); }
    }
  }
  return { api, local, folder, proxy, cloudProxy, geo, profile: prof };
}

const PROXY_STATUS_PATH = path.join(ROOT, 'proxy-status.json');
const ROTATION_PATH = path.join(ROOT, 'proxy-rotation.json');
function loadProxyStatus() { try { return JSON.parse(fs.readFileSync(PROXY_STATUS_PATH, 'utf8')) || {}; } catch { return {}; } }
function saveProxyStatus(o) { try { fs.writeFileSync(PROXY_STATUS_PATH, JSON.stringify(o, null, 2)); } catch {} }

/**
 * Next proxy in rotation for a NEW account (settings.proxy.rotatePerAccount).
 * Persists the pointer in proxy-rotation.json and skips proxies marked bad in proxy-status.json.
 * Guarantees consecutive accounts never reuse the same credential while a healthy alternative exists.
 */
export function nextRotatingProxy(settings, { skipName } = {}) {
  const list = settings.proxy?.list || [];
  if (!list.length) return null;
  let rot = { next: 0, last: '' };
  try { rot = { ...rot, ...JSON.parse(fs.readFileSync(ROTATION_PATH, 'utf8')) }; } catch {}
  const st = loadProxyStatus();
  const now = Date.now();
  const isBad = (p) => Boolean(st[p.name] && st[p.name].bad && now - st[p.name].bad < 2 * 3600 * 1000);
  const start = Number(rot.next) || 0;
  let pick = null;
  for (let k = 0; k < list.length; k++) {
    const idx = (start + k) % list.length;
    const p = list[idx];
    if (skipName && p.name === skipName) continue;
    if (isBad(p)) continue;
    pick = { idx, p };
    break;
  }
  if (!pick) { const idx = start % list.length; pick = { idx, p: list[idx] }; }
  try { fs.writeFileSync(ROTATION_PATH, JSON.stringify({ next: (pick.idx + 1) % list.length, last: pick.p.name })); } catch {}
  return pick.p;
}

/** Make sure the Vision desktop app / local API is up (launches Vision.app if needed). */
export async function ensureVisionLocal(settings, log) {
  const localBase = settings.vision.localBase, H = { 'X-Token': settings.vision.token };
  const alive = async () => {
    try { const r = await fetch(localBase + '/list', { headers: H, signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
  };
  if (await alive()) return true;
  log?.('Vision local API is down -> launching Vision.app ...');
  try {
    if (process.platform === 'win32') {
      // Windows: start Vision.exe from the usual install locations, else let the shell resolve "Vision"
      const cands = [
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Vision', 'Vision.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Vision', 'Vision.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Vision', 'Vision.exe'),
      ].filter(Boolean);
      const exe = cands.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
      if (exe) spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
      else spawn('cmd', ['/c', 'start', '', 'Vision'], { detached: true, stdio: 'ignore' }).unref();
    } else {
      execFileSync('open', ['-a', 'Vision'], { stdio: 'ignore' });
    }
  } catch (e) {
    log?.('could not launch Vision: ' + e.message);
  }
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await alive()) return true;
  }
  log?.('Vision local API still not reachable after launching');
  return false;
}

export async function startProfileForAccount(settings, email, opts = {}) {
  const stuff = await ensureProfileForAccount(settings, email, opts);
  const { local, folder, profile } = stuff;
  const res = await local.start(folder.id, profile.id, opts.args);
  if (!res.success) throw new Error('Vision start failed: ' + JSON.stringify(res));
  return { ...stuff, port: res.port, pid: res.pid };
}

export async function stopProfileForAccount(settings, folderId, profileId) {
  const local = makeLocal(settings);
  try {
    return await local.stop(folderId, profileId);
  } catch (e) {
    return { success: false, message: e.message };
  }
}

export async function waitForCdpPort(port, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** Start the Vision profile, automatically failing over to the next configured proxy if Vision rejects one. */
export async function startProfileWithFailover(settings, email, { proxyName, log, args } = {}) {
  await ensureVisionLocal(settings, log);
  const all = (settings.proxy?.list || []).map((p) => p.name);
  const first = proxyName || settings.proxy?.active || all[0];
  const raw = [first, ...all.filter((n) => n !== first)].filter(Boolean);
  const st = loadProxyStatus();
  const now = Date.now();
  // measure latency for proxies we haven't timed recently (cached 6h) — fastest fallbacks first.
  // PROBED IN PARALLEL (8 at a time, 4s cap): serial curl probing cost ~35s before a profile could even start.
  let dirty = false;
  const need = raw
    .filter((n) => { const cur = st[n] || {}; return !(cur.lat && cur.latTs && now - cur.latTs < 6 * 3600 * 1000); })
    .map((n) => ({ n, p: (settings.proxy?.list || []).find((x) => x.name === n) }))
    .filter((x) => x.p);
  const probe = (p) =>
    new Promise((res) => {
      execFile(
        'curl',
        ['-s', '-m', '4', '--socks5-hostname', `${p.host}:${p.port}`, '-U', `${p.username || ''}:${p.password || ''}`, 'https://api.ipify.org', '-o', '/dev/null', '-w', '%{time_total}'],
        { encoding: 'utf8', timeout: 6000 },
        (err, out) => res(err ? 0 : Math.max(0, Number(out) || 0))
      );
    });
  for (let i = 0; i < need.length; i += 8) {
    const chunk = need.slice(i, i + 8);
    const times = await Promise.all(chunk.map((x) => probe(x.p)));
    chunk.forEach((x, k) => {
      if (times[k] > 0) { st[x.n] = { ...(st[x.n] || {}), lat: times[k], latTs: Date.now() }; dirty = true; }
    });
  }
  if (dirty) saveProxyStatus(st);
  const isBad = (n) => st[n] && st[n].bad && now - st[n].bad < 2 * 3600 * 1000;
  const healthy = raw.filter((n) => !isBad(n)).sort((a, b) => (st[a]?.lat ?? 99) - (st[b]?.lat ?? 99));
  const badOnes = raw.filter((n) => isBad(n)).sort((a, b) => (st[a]?.lat ?? 99) - (st[b]?.lat ?? 99));
  // keep the session's assigned proxy first if it's healthy (so accounts still rotate IPs), else go straight to the fastest healthy one
  const preferred = healthy.includes(first) ? [first, ...healthy.filter((n) => n !== first)] : healthy;
  const order = [...new Set([...preferred, ...badOnes])];
  if (order.length > 1) log?.(`proxy order by health/latency: ${order.map((n) => `${n}${st[n]?.lat ? '(' + Number(st[n].lat).toFixed(1) + 's)' : ''}${isBad(n) ? '[bad]' : ''}`).join(', ')}`);
  let tried = new Set();
  let lastErr = null;
  for (const pn of order) {
    if (tried.has(pn)) continue;
    tried.add(pn);
    let st = null;
    try {
      st = await ensureProfileForAccount(settings, email, { proxyName: pn, rebind: true });
    } catch (e) {
      const em = String(e.message || e);
      log?.(`proxy ${pn} geo/connection check failed (${em.split('\n')[0].slice(0, 90)}) -> trying next proxy`);
      const ps = loadProxyStatus();
      ps[pn] = { bad: Date.now(), msg: em.slice(0, 120) };
      saveProxyStatus(ps);
      lastErr = new Error(`proxy ${pn} failed: ${em.split('\n')[0]}`);
      continue;
    }
    let res = null;
    let msg = '';
    try {
      res = await st.local.start(st.folder.id, st.profile.id, args);
    } catch (e) {
      msg = e.message || String(e);   // makeLocal throws on HTTP errors (500 Proxy error ...)
    }
    if (res && res.success) {
      const ps = loadProxyStatus();
      ps[pn] = { ok: Date.now(), bad: 0 };
      saveProxyStatus(ps);
      return { ...st, port: res.port, pid: res.pid };
    }
    if (!msg) msg = String(res?.message || res?.raw || 'start failed');
    if (/proxy/i.test(msg)) {
      log?.(`proxy ${pn} rejected by Vision (${msg.slice(0, 120)}) -> trying next proxy`);
      await st.api.deleteProfile(st.folder.id, st.profile.id).catch(() => {});
      const ps = loadProxyStatus();
      ps[pn] = { bad: Date.now(), msg: String(msg).slice(0, 120) };
      saveProxyStatus(ps);
      lastErr = new Error(`Vision start failed with proxy ${pn}: ${msg}`);
      continue;
    }
    throw new Error('Vision start failed: ' + (msg || JSON.stringify(res)));
  }
  throw lastErr || new Error('Vision start failed: no proxy worked');
}
