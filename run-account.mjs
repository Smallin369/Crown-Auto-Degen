// Drives ONE signup.mjs run: creates a temp-mail.io inbox, invents the personal details,
// answers the CLI prompts and feeds the email verification link when it arrives.
// Usage: node run-account.mjs --slot 0 --slots 3 [--proxy gate1]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSettings } from './lib/vision.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const slot = getArg('--slot', '0');
const slots = getArg('--slots', '3');
const proxyName = getArg('--proxy', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const settings = loadSettings();
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const FIRST = ['James', 'Michael', 'Robert', 'John', 'David', 'William', 'Richard', 'Joseph', 'Thomas', 'Daniel', 'Mary', 'Patricia', 'Jennifer', 'Linda', 'Elizabeth', 'Barbara', 'Susan', 'Jessica', 'Sarah', 'Karen'];
const LAST = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez', 'Hernandez', 'Lopez', 'Gonzalez', 'Wilson', 'Anderson', 'Thomas', 'Taylor', 'Moore', 'Jackson', 'Martin'];
const STREETS = ['123 Main St', '456 Oak St', '789 Pine St', '321 Maple Ave', '654 Cedar Ln', '987 Elm St'];

// geo of the proxy -> city / state / zip for the billing address
function geoFor(proxyNameOrActive) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(path.join(ROOT, 'geo-cache.json'), 'utf8')); } catch {}
  const p = (settings.proxy.list || []).find((x) => x.name === (proxyNameOrActive || settings.proxy.active)) || settings.proxy.list[0];
  const key = `${p.host}:${p.port}:${p.username}`;
  return { proxy: p, geo: cache[key] || null };
}

async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  return r.json();
}
async function getJson(url) {
  const r = await fetch(url);
  return r.json();
}

async function main() {
  const { proxy, geo } = geoFor(proxyName);
  const inbox = await postJson('https://api.internal.temp-mail.io/api/v3/email/new', { min_name_length: 8, max_name_length: 12 });
  const email = inbox.email, token = inbox.token;

  const dobYear = 1982 + Math.floor(Math.random() * 14);
  const dobMonth = 1 + Math.floor(Math.random() * 12);
  const dobDay = 1 + Math.floor(Math.random() * 27);
  const details = {
    firstName: pick(FIRST),
    lastName: pick(LAST),
    title: Math.random() < 0.5 ? 'Mr' : 'Ms',
    dobMonth: String(dobMonth),
    dobDay: String(dobDay),
    dobYear: String(dobYear),
    email,
    password: 'Probe123!xyz',
    street: pick(STREETS),
    city: geo?.city || 'Austin',
    state: geo?.region || 'TX',
    zip: geo?.zip || '78701',
    country: 'US',
    phone: '',
  };
  console.log(`[#${slot}] email=${email} | ${details.firstName} ${details.lastName} | ${details.street}, ${details.city} ${details.state} ${details.zip} | proxy=${proxy.name}`);

  const tile = settings.batch?.tile === false ? '0' : '1';
  const child = spawn(process.execPath, [path.join(ROOT, 'signup.mjs'), '--slot', slot, '--slots', slots, '--tile', tile, '--proxy', proxy.name], {
    cwd: ROOT,
    env: { ...process.env, CC_NEW_NUMBER: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; process.stdout.write(String(d).split('\n').filter(Boolean).map((l) => `[#${slot}] ${l}`).join('\n') + '\n'); });
  child.stderr.on('data', (d) => { out += d; process.stderr.write(`[#${slot}] ${String(d)}`); });

  // answer the profile prompts (order must match promptProfile() in lib/ls.mjs)
  const answers = [details.firstName, details.lastName, details.title, details.dobMonth, details.dobDay, details.dobYear, details.email, details.password, details.street, details.city, details.state, details.zip, details.country, details.phone];
  child.stdin.write(answers.join('\n') + '\n');

  // poll the inbox for the verification link
  let link = '';
  for (let i = 0; i < 45 && !link; i++) {
    await sleep(1500);
    try {
      const msgs = await getJson(`https://api.internal.temp-mail.io/api/v3/email/${email}/messages?token=${token}`);
      const m = (msgs || []).find((x) => /verify|confirm/i.test(x.subject || '') || /auth\/action/i.test((x.body_text || '') + (x.body_html || '')));
      if (m) {
        const txt = (m.body_text || '') + (m.body_html || '');
        const l = (txt.match(/https?:\/\/[^\s"'<>]*\/auth\/action[^\s"'<>]*/) || [])[0];
        if (l) link = l;
      }
    } catch {}
    if (child.exitCode !== null) break;
  }
  if (link) {
    child.stdin.write(link + '\n');
    console.log(`[#${slot}] verification link delivered`);
  } else {
    console.log(`[#${slot}] NO verification mail received`);
  }
  try { child.stdin.end(); } catch {}

  let code = await new Promise((res) => child.on('exit', (c) => res(c)));
  // auto-resume if the run was paused (profile closed) or stopped unexpectedly with state saved
  for (let r = 1; r <= 3 && code !== 0; r++) {
    console.log(`[#${slot}] exit=${code} -> auto-resume attempt ${r} ...`);
    const rc = spawn(process.execPath, [path.join(ROOT, 'resume.mjs'), '--email', email], { cwd: ROOT, env: { ...process.env, CC_NEW_NUMBER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    rc.stdout.on('data', (d) => process.stdout.write(String(d).split('\n').filter(Boolean).map((l) => `[#${slot}] ${l}`).join('\n') + '\n'));
    rc.stderr.on('data', (d) => process.stderr.write(`[#${slot}] ${String(d)}`));
    code = await new Promise((res) => rc.on('exit', (c) => res(c)));
    if (code === 0) break;
  }
  console.log(`[#${slot}] DONE exit=${code} email=${email}`);
  process.exit(code === 0 ? 0 : 2);
}
main().catch((e) => { console.error('run-account error:', e.message); process.exit(1); });
