// ZeroFraud mail API client  (base: https://app.zerofraud.is/api/dev/v1, Bearer key)
import { loadSettings } from './vision.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cfg(settings) {
  const z = (settings || loadSettings()).zerofraud || {};
  return {
    base: String(z.base || 'https://app.zerofraud.is/api/dev/v1').replace(/\/+$/, ''),
    key: z.apiKey || process.env.ZEROFRAUD_API_KEY || '',
    domain: z.domain || '',
    isPrivate: z.isPrivate !== false,
  };
}

export function isConfigured(settings) {
  return Boolean(cfg(settings).key);
}

async function api(settings, method, path, body, query) {
  const c = cfg(settings);
  if (!c.key) throw new Error('zerofraud apiKey is not set (settings.zerofraud.apiKey)');
  const u = new URL(c.base + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  const r = await fetch(u, {
    method,
    headers: { Authorization: `Bearer ${c.key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!r.ok) throw new Error(`zerofraud ${method} ${path} -> ${r.status}: ${text.slice(0, 200)}`);
  return json;
}

export const account = (s) => api(s, 'GET', '/account');
export const pricing = (s) => api(s, 'GET', '/pricing');
export const domains = (s) => api(s, 'GET', '/domains');
export const mailboxes = (s, { page, limit } = {}) => api(s, 'GET', '/mailboxes', undefined, { page, limit });

/** Domain names unlocked for this account (GET /domains). */
export async function domainNames(settings) {
  const res = await domains(settings);
  const out = [];
  const walk = (v) => {
    if (!v) return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') {
      if (typeof v.name === 'string' && v.name.includes('.')) out.push(v.name);
      else if (typeof v.domain === 'string' && v.domain.includes('.')) out.push(v.domain);
      else for (const k of Object.keys(v)) walk(v[k]);
    }
  };
  walk(res);
  return [...new Set(out)];
}

const LOCAL_A = 'abcdefghijklmnopqrstuvwxyz';
function randomLocalPart() {
  const len = 7 + Math.floor(Math.random() * 4);
  let s = '';
  for (let i = 0; i < len; i++) s += LOCAL_A[Math.floor(Math.random() * LOCAL_A.length)];
  if (Math.random() < 0.5) s += String(10 + Math.floor(Math.random() * 89));
  return s;
}

/** Random mailbox on a RANDOM domain (picked from the unlocked domains each call).
 *  Creates via POST /mailboxes {address}, falls back to POST /mailboxes/quick. */
export async function quickMailbox(settings, { domain, isPrivate } = {}) {
  const c = cfg(settings);
  let dom = domain || '';
  if (!dom) {
    try {
      const names = await domainNames(settings);
      if (names.length) dom = names[Math.floor(Math.random() * names.length)];
    } catch {}
  }
  if (dom) {
    const addr = `${randomLocalPart()}@${dom}`;
    try {
      const res = await api(settings, 'POST', '/mailboxes', { address: addr });
      const got = findAddress(res) || addr;
      return { address: got, domain: dom, raw: res };
    } catch (e) {
      // fall through to quick
    }
  }
  const res = await api(settings, 'POST', '/mailboxes/quick', isPrivate !== false ? { isPrivate: true } : {});
  const addr = findAddress(res);
  return { address: addr, raw: res };
}

export async function createMailbox(settings, address, { isPrivate } = {}) {
  const c = cfg(settings);
  const body = { address };
  if (isPrivate !== undefined ? isPrivate : c.isPrivate) body.isPrivate = true;
  return api(settings, 'POST', '/mailboxes', body);
}

export const getMailbox = (s, mailbox) => api(s, 'GET', `/mailboxes/${encodeURIComponent(mailbox)}`);
export const messages = (s, mailbox, q = {}) => api(s, 'GET', `/mailboxes/${encodeURIComponent(mailbox)}/messages`, undefined, q);
export const otps = (s, mailbox, q = {}) => api(s, 'GET', `/mailboxes/${encodeURIComponent(mailbox)}/otps`, undefined, q);
export const confirmationLinks = (s, mailbox, q = {}) => api(s, 'GET', `/mailboxes/${encodeURIComponent(mailbox)}/confirmation-links`, undefined, q);
export const getMessage = (s, id, q = {}) => api(s, 'GET', `/messages/${id}`, undefined, q);

// ---- helpers over unknown response shapes ----

export function findAddress(obj) {
  let found = '';
  const walk = (v) => {
    if (found || !v) return;
    if (typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v)) { found = v; return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') for (const k of ['address', 'mailbox', 'email', 'value', 'name', 'data', 'result', 'mailboxAddress']) if (k in v) walk(v[k]);
    if (!found && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(obj);
  return found;
}

export function collectLinks(obj) {
  const out = [];
  const walk = (v) => {
    if (!v) return;
    if (typeof v === 'string') {
      const m = v.match(/https?:\/\/[^\s"'<>]+/g);
      if (m) out.push(...m);
      return;
    }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(obj);
  return [...new Set(out)];
}

const pickVerifyLink = (links) =>
  links.find((l) => /\/auth\/action/i.test(l) && /verifyEmail|oobCode/i.test(l)) ||
  links.find((l) => /\/auth\/action/i.test(l)) ||
  links.find((l) => /crowncoins/i.test(l) && /verif|confirm/i.test(l)) ||
  '';

/** Poll /confirmation-links (cursor loop) until a CrownCoins verification link shows up. */
export async function waitForConfirmationLink(settings, mailbox, { timeoutMs = 150000, pollMs = 1200, onTick } = {}) {
  const t0 = Date.now();
  let cursor = undefined;
  let seen = new Set();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await confirmationLinks(settings, mailbox, { limit: 25, cursor });
      const links = collectLinks(res);
      const fresh = links.filter((l) => !seen.has(l));
      fresh.forEach((l) => seen.add(l));
      const hit = pickVerifyLink(fresh) || pickVerifyLink(links);
      if (hit) return hit;
      cursor = res?.nextCursor || res?.cursor || res?.data?.nextCursor || cursor;
      onTick?.({ count: links.length });
    } catch (e) {
      onTick?.({ error: e.message });
    }
    await sleep(pollMs);
  }
  throw new Error('zerofraud: timeout waiting for confirmation link');
}
