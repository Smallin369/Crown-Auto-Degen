// Seed ./sdk-cache with the static payment-SDK files the securepay iframe loads.
// Fetches them DIRECTLY from this mac (no proxy) — the cache is then served to the browser by
// lib/payroute.mjs, so the payment iframe needs 0 proxy connections for the SDKs.
//   node tools/seed-sdk-cache.mjs [--proxy name]      (optional: fetch through a settings proxy instead)
import fs from 'node:fs';
import { writeCache, SDKCACHE_DIR, isCacheableUrl } from '../lib/payroute.mjs';
import { loadSettings } from '../lib/vision.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const URLS = [
  'https://js.pay.com/v1.js',
  'https://htp.tokenex.com/Iframe/Iframe-v3.93.min.js',
  'https://cdn.safecharge.com/safecharge_resources/v1/websdk/safecharge.js',
  'https://hosted.paysafe.com/js/v1/latest/paysafe.min.js',
  'https://applepay.cdn-apple.com/jsapi/1.latest/apple-pay-sdk.js',
  'https://pay.google.com/gp/p/js/pay.js',
  'https://js.pay.com/builds/hosted-fields/commits/db8a6bb/static/js/main.4fe64dde.js',
  'https://js.pay.com/builds/hosted-fields/commits/db8a6bb/static/css/main.c719a24e.css',
];
const DROP = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);

fs.mkdirSync(SDKCACHE_DIR, { recursive: true });
let ok = 0, fail = 0;
for (const url of URLS) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*', referer: 'https://crowncoinscasino.com/' }, redirect: 'follow' });
    const body = Buffer.from(await r.arrayBuffer());
    const headers = {};
    for (const [k, v] of r.headers.entries()) if (!DROP.has(k.toLowerCase())) headers[k] = v;
    if (!r.ok || !body.length) throw new Error('HTTP ' + r.status);
    if (!isCacheableUrl(url)) throw new Error('not cacheable');
    writeCache(url, r.status, headers, body);
    ok++;
    console.log(`cached ${r.status} ${String(body.length).padStart(8)}b  ${url}`);
  } catch (e) {
    fail++;
    console.log(`FAILED        ${url} — ${String(e.message || e).slice(0, 80)}`);
  }
}
console.log(`\nsdk-cache: ${ok} ok, ${fail} failed → ${SDKCACHE_DIR}`);
const s = loadSettings();
console.log(`proxy config: ${(s.proxy?.list || []).length} proxy(ies), active=${s.proxy?.active}`);
process.exit(fail ? 1 : 0);
