// Payment-SDK asset cache + retry layer for the securepay iframe.
//
// Why: the /securepay/order-summary iframe pulls static JS from third-party hosts
//   js.pay.com · rs.pay.com · htp.tokenex.com · cdn.safecharge.com · hosted.paysafe.com ·
//   applepay.cdn-apple.com · pay.google.com
// Through a SOCKS proxy those take 1.5-3s each and can fail mid-flight (ERR_SOCKS_CONNECTION_FAILED) —
// and Chromium NEVER retries a failed subresource, so the "Credit Card" method button never renders
// (the flow then waits 30-100s, reloads the iframe, restarts the profile…).
//
// This installs a Playwright route on the payment hosts that:
//   * serves static SDK files from ./sdk-cache instantly (0 ms, 0 proxy sockets, works even if the
//     proxy provider blocks that CDN)
//   * retries the request up to 3x if the proxy fails it
//   * caches every newly downloaded static file into ./sdk-cache for the next run
//
// Dynamic requests (/fp/tags.js, /hosted-fields/preload) are retried but never cached.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SDKCACHE_DIR = path.join(path.dirname(HERE), 'sdk-cache');

export const PAY_HOSTS = ['js.pay.com', 'rs.pay.com', 'htp.tokenex.com', 'cdn.safecharge.com', 'hosted.paysafe.com', 'applepay.cdn-apple.com', 'pay.google.com'];
export const PAY_HOST_RE = new RegExp('^https?://([a-z0-9-]+\\.)*(' + PAY_HOSTS.map((h) => h.replace(/\./g, '\\.')).join('|') + ')/', 'i');

/** Static SDK files are cacheable; the fingerprint + hosted-field preload requests are per-session. */
export const isCacheableUrl = (url) =>
  /\.(js|css)(\?|$)/i.test(url) && !/\/fp\/tags\.js/i.test(url) && !/\/fp\/check\.js/i.test(url) && !/hosted-fields\/preload/i.test(url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cacheFile(url) {
  const host = (() => { try { return new URL(url).hostname; } catch { return 'x'; } })();
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
  return path.join(SDKCACHE_DIR, `${host}__${hash}.json`);
}

export function readCache(url) {
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile(url), 'utf8'));
    if (!j || typeof j.body !== 'string') return null;
    return { status: j.status || 200, headers: j.headers || {}, body: Buffer.from(j.body, 'base64') };
  } catch { return null; }
}

export function writeCache(url, status, headers, body) {
  try {
    fs.mkdirSync(SDKCACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile(url), JSON.stringify({ url, status, headers, bytes: body.length, ts: Date.now(), body: Buffer.from(body).toString('base64') }));
  } catch {}
}

// headers we must not replay from a cached body (encoded/length/cookie specifics)
const DROP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);
function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) if (!DROP_HEADERS.has(k.toLowerCase())) out[k] = v;
  return out;
}

/**
 * Install the payment-host route on a page. Idempotent per page.
 * ctx.log is used for status lines; ctx.onPayFail (optional) is called for every final failure.
 */
export function installPaymentRoute(page, ctx = {}) {
  if (page.__ccPayRoute) return page.__ccPayRoute;
  const log = ctx.log || (() => {});
  const stats = { hits: 0, fetched: 0, retried: 0, failed: 0, failures: [] };
  const handler = async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() !== 'GET') return route.continue().catch(() => {});
    // 1) instant from disk cache
    if (isCacheableUrl(url)) {
      const c = readCache(url);
      if (c) {
        stats.hits++;
        return route.fulfill({ status: c.status, headers: c.headers, body: c.body }).catch(() => {});
      }
    }
    // 2) fetch through the browser with retries on proxy failures
    let lastErr = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const resp = await route.fetch({ timeout: 25000 });
        const status = resp.status();
        const body = await resp.body();
        const headers = cleanHeaders(resp.headers());
        if (isCacheableUrl(url) && status >= 200 && status < 300) writeCache(url, status, headers, body);
        stats.fetched++;
        return route.fulfill({ status, headers, body }).catch(() => {});
      } catch (e) {
        lastErr = String(e.message || e).replace(/^net::/, '').slice(0, 80);
        stats.retried++;
        if (attempt < 3) await sleep(300 * attempt);
      }
    }
    stats.failed++;
    const short = url.replace(/^https?:\/\//, '').slice(0, 90);
    stats.failures.push({ url: short, err: lastErr, t: Date.now() });
    log(`  [payroute] FAILED ${short} (${lastErr}) after 3 attempts`);
    ctx.onPayFail?.({ url, err: lastErr, source: 'payroute' });
    return route.abort().catch(() => {});
  };
  // do not await page.route (older playwright returns void)
  try { page.route(PAY_HOST_RE, handler); } catch {}
  page.__ccPayRoute = stats;
  return stats;
}
