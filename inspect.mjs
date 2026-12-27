// Dump the current crowncoins page structure so selectors can be written/verified.
// Usage: npm run inspect   (or: CDP_PORT=9222 node inspect.mjs [--all])
import { attach } from './lib/ls.mjs';

const showAll = process.argv.includes('--all');

const { page } = await attach();
await page.waitForLoadState('domcontentloaded').catch(() => {});

console.log('URL:', page.url());
console.log('TITLE:', await page.title().catch(() => ''));

const dump = await page.evaluate((showAll) => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const attr = (el, n) => el.getAttribute(n) || undefined;
  const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));

  const fields = [...document.querySelectorAll('input,select,textarea')]
    .filter((el) => showAll || vis(el))
    .map((el) => clean({
      tag: el.tagName.toLowerCase(),
      type: attr(el, 'type'),
      name: attr(el, 'name'),
      id: attr(el, 'id'),
      placeholder: attr(el, 'placeholder'),
      ariaLabel: attr(el, 'aria-label'),
      autocomplete: attr(el, 'autocomplete'),
      label: el.labels?.[0]?.innerText?.trim().slice(0, 60) || undefined,
      options: el.tagName === 'SELECT' ? [...el.options].slice(0, 14).map((o) => `${o.value}|${o.text.trim()}`) : undefined,
      checked: el.type === 'checkbox' || el.type === 'radio' ? el.checked : undefined,
      value: el.tagName === 'SELECT' ? el.value : undefined,
    }));

  const buttons = [...document.querySelectorAll('button,[role=button],a[href]')]
    .filter((el) => (showAll || vis(el)))
    .map((el) => ({ tag: el.tagName.toLowerCase(), text: (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60), href: el.tagName === 'A' ? el.getAttribute('href') : undefined }))
    .filter((b) => b.text || b.href)
    .slice(0, 80);

  const frames = [...document.querySelectorAll('iframe')].map((f) => ({ src: (f.getAttribute('src') || '').slice(0, 120), id: f.id || undefined, title: f.title || undefined }));

  return { fields, buttons, frames };
}, showAll);

console.log('\n=== FIELDS ===');
for (const f of dump.fields) console.log(JSON.stringify(f));
console.log('\n=== BUTTONS / LINKS ===');
for (const b of dump.buttons) console.log(JSON.stringify(b));
if (dump.frames.length) {
  console.log('\n=== IFRAMES ===');
  for (const f of dump.frames) console.log(JSON.stringify(f));
}

// Text snippets useful for finding labels
const text = await page.evaluate(() => document.body.innerText.replace(/\n{2,}/g, '\n').slice(0, 2500));
console.log('\n=== BODY TEXT (first 2500 chars) ===\n' + text);
process.exit(0);
