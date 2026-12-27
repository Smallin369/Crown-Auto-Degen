// PVADeals SMS verification API v3 (buy a non-VoIP number, poll for the SMS code, flag/refund).
import { loadSettings } from './vision.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cfg(settings) {
  const c = settings.pvadeals || {};
  return {
    base: c.base || 'https://prod-v3.pvadeals.com',
    key: c.apiKey,
    serviceId: c.serviceId,
    state: c.state,
    ...c,
  };
}

async function call(settings, method, path, body) {
  const c = cfg(settings);
  const r = await fetch(c.base + path, {
    method,
    headers: { Authorization: `Bearer ${c.key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!r.ok) throw new Error(`PVADeals ${method} ${path} -> ${r.status}: ${text.slice(0, 200)}`);
  return json;
}

/** Buy one STR number for the configured service. Returns { id, number (E.164 like +1313...), status }. */
export async function purchaseNumber(settings, { state, serviceId } = {}) {
  const c = cfg(settings);
  const svc = { serviceId: serviceId || c.serviceId };
  const st = state || c.state;
  if (st) svc.state = st;
  const res = await call(settings, 'POST', '/v3/api/purchase', { services: [svc] });
  const req = res.data?.requests?.[0];
  if (!req) throw new Error('PVADeals purchase returned no request: ' + JSON.stringify(res).slice(0, 200));
  return { id: req._id, number: req.number, status: req.status, raw: req };
}

/** Poll the request until an SMS code arrives. Returns { pin, message, request }. */
export async function waitForCode(settings, requestId, { timeoutSeconds, pollSeconds, onTick } = {}) {
  const c = cfg(settings);
  const timeout = (timeoutSeconds || c.timeoutSeconds || 300) * 1000;
  const poll = (pollSeconds || c.pollSeconds || 5) * 1000;
  const t0 = Date.now();
  let lastCount = -1;
  while (Date.now() - t0 < timeout) {
    const res = await call(settings, 'GET', `/v3/api/request/${requestId}`);
    const d = res.data;
    const codes = d.codes || [];
    if (codes.length) {
      const code = codes[0];
      return { pin: code.pin || extractPin(code.message), message: code.message, request: d };
    }
    if (codes.length !== lastCount) {
      lastCount = codes.length;
      onTick?.({ status: d.status });
    }
    if (['FLAGGED', 'TIMEOUT', 'CANCELLED'].includes(d.status) && !codes.length) {
      throw new Error(`PVADeals request ${requestId} ended without code: ${d.status}`);
    }
    await sleep(poll);
  }
  throw new Error('PVADeals: timed out waiting for SMS code');
}

export function extractPin(message = '') {
  const m = message.match(/\b(\d{4,8})\b/);
  return m ? m[1] : '';
}

export async function flagNumber(settings, requestId) {
  return call(settings, 'POST', `/v3/api/flag/${requestId}`);
}

export async function balance(settings) {
  return (await call(settings, 'GET', '/v3/api/balance')).data;
}

export { cfg as pvadealsConfig };

/** Reuse an already-purchased, still-active number for this service (avoids paying twice on resume). */
export async function findActiveNumber(settings) {
  const c = cfg(settings);
  try {
    const res = await call(settings, 'GET', '/v3/api/requests?first=20&orderBy=desc');
    const edges = res.data?.data?.edges || [];
    const now = Date.now();
    for (const e of edges) {
      const n = e.node;
      if (!n || n.serviceId !== c.serviceId) continue;
      if (!['RESERVED', 'PENDING'].includes(n.status)) continue;
      if (n.endTime && new Date(n.endTime).getTime() < now) continue;
      return { id: n._id, number: n.number, status: n.status, raw: n, reused: true };
    }
  } catch {}
  return null;
}

/** Latest request for this service (any recent status) — used to recover a code after a pause/resume. */
export async function findRecentNumber(settings, maxAgeMinutes = 90) {
  const c = cfg(settings);
  try {
    const res = await call(settings, 'GET', '/v3/api/requests?first=10&orderBy=desc');
    const edges = res.data?.data?.edges || [];
    const cutoff = Date.now() - maxAgeMinutes * 60000;
    for (const e of edges) {
      const n = e.node;
      if (!n || n.serviceId !== c.serviceId) continue;
      if (new Date(n.createdAt).getTime() < cutoff) continue;
      return { id: n._id, number: n.number, status: n.status, raw: n };
    }
  } catch {}
  return null;
}
