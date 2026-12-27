// Test a list of proxies (liveness + latency + CONNECTION-CAP + payment-host reachability).
//   node tools/proxy-test.mjs '[{"name":"bt1","type":"SOCKS5","host":"...","port":1337,"username":"..","password":".."}]' [--n=20] [--no-hosts]
//
// CONNECTION-CAP matters: one CrownCoins profile holds 20-45 sockets (lobby + payment iframe + SDK hosts).
// A SOCKS gateway that only allows ~15 concurrent connections makes the payment hosts fail with
// ERR_SOCKS_CONNECTION_FAILED and the "Credit Card" option never renders. We probe N parallel requests
// and report how many succeed -> 'cap.ok'. Anything below 25 is flagged in 'cap.small'.
//
// Output: one "RESULT {json}" line per proxy (the GUI parses name / ok / ip / city / region / ms / error).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const pexec = promisify(execFile);

const argv = process.argv.slice(2);
const flags = Object.fromEntries(argv.filter((a) => a.startsWith('--')).map((a) => { const [k, v] = a.slice(2).split('='); return [k, v === undefined ? true : v]; }));
const raw = argv.find((a) => a.startsWith('[')) || '[]';
let list;
try { list = JSON.parse(raw); } catch { console.error('bad json'); process.exit(1); }
if (!Array.isArray(list)) list = [];
const N = Number(flags.n || 20);
const POOL = Math.max(1, Number(flags.pool || 3));   // proxies probed simultaneously
const HOSTS = [
  'https://js.pay.com/v1.js',
  'https://rs.pay.com/fp/tags.js?org_id=k8vif92e&session_id=probe',
  'https://htp.tokenex.com/Iframe/Iframe-v3.93.min.js',
  'https://cdn.safecharge.com/safecharge_resources/v1/websdk/safecharge.js',
  'https://hosted.paysafe.com/js/v1/latest/paysafe.min.js',
  'https://pay.google.com/gp/p/js/pay.js',
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

const proxyArgs = (p) => ['--proxy', `socks5h://${p.host}:${p.port}`, '-U', `${p.username || ''}:${p.password || ''}`];

async function curl(p, extra, timeoutMs = 12000) {
  try {
    const { stdout } = await pexec('curl', ['-sS', '-m', String(Math.ceil(timeoutMs / 1000)), ...proxyArgs(p), ...extra], { encoding: 'utf8', timeout: timeoutMs + 1500, maxBuffer: 4 * 1024 * 1024 });
    return { out: stdout, err: '' };
  } catch (e) {
    return { out: String(e.stdout || ''), err: String(e.stderr || e.message || '') };
  }
}

async function probe(p) {
  const t0 = Date.now();
  // 1) liveness + geo
  const geo = await curl(p, ['http://ip-api.com/json/?fields=status,query,city,regionName,isp'], 8000);
  let j = null;
  try { j = JSON.parse(geo.out); } catch {}
  if (!j || j.status !== 'success') {
    const msg = (geo.err || geo.out || '').trim();
    const err = /socks|refused|closed|denied|ruleset/i.test(msg) ? 'SOCKS FAIL' : (/auth|407/i.test(msg) ? 'AUTH FAIL' : 'DEAD (timeout)');
    return { name: p.name, ok: false, error: err + (msg ? ' — ' + msg.split('\n')[0].slice(0, 60) : ''), ms: Date.now() - t0 };
  }
  const res = { name: p.name, ok: true, ip: j.query, city: j.city, region: j.regionName, isp: j.isp, ms: Date.now() - t0 };

  // 2) concurrency probe: N parallel requests to https://example.com
  const t1 = Date.now();
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      curl(p, ['-o', '/dev/null', '-w', '%{http_code}', `https://example.com/?cccap=${i}&r=${Math.random()}`], 15000).then((r) => ({ code: (r.out || '').trim(), err: r.err }))
    )
  );
  const ok = results.filter((r) => r.code === '200').length;
  res.cap = { n: N, ok, fail: N - ok, small: ok < Math.min(N, 25), ms: Date.now() - t1 };

  // 3) payment-host reachability (some providers (bottingtools) block a few payment CDNs with SOCKS ruleset code 2)
  if (!flags['no-hosts']) {
    const hres = await Promise.all(
      HOSTS.map((u) =>
        curl(p, ['-o', '/dev/null', '-w', '%{http_code}', '-H', `User-Agent: ${UA}`, '-H', 'Referer: https://crowncoinscasino.com/', u], 12000).then((r) => ({ u, code: (r.out || '').trim() }))
      )
    );
    res.hosts = { ok: hres.filter((h) => h.code && h.code !== '000').length, blocked: hres.filter((h) => !h.code || h.code === '000').map((h) => h.u.replace(/^https?:\/\//, '').split('/')[0]) };
  }
  return res;
}

// probe proxies in small parallel batches (each proxy = 1 liveness + N parallel + 6 host curls)
let next = 0;
async function worker() {
  while (next < list.length) {
    const p = list[next++];
    let r;
    try { r = await probe(p); } catch (e) { r = { name: p.name, ok: false, error: 'probe error: ' + String(e.message || e).slice(0, 60), ms: 0 }; }
    console.log('RESULT ' + JSON.stringify(r));
  }
}
await Promise.all(Array.from({ length: Math.min(POOL, list.length) }, () => worker()));
