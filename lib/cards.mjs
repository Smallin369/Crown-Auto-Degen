// Credit-card list parsing for the post-goal purchase step.
// Line format: number|exp|cvv|street|city|state|zip   (address optional)
// (legacy 8-field lines with a name in position 4 are still understood)

export function normalizeExp(s) {
  let t = String(s || '').trim().replace(/\s/g, '');
  let m = t.match(/^(\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    const mm = String(Math.min(12, Math.max(1, Number(m[1])))).padStart(2, '0');
    const yy = m[2].slice(-2);
    return `${mm}/${yy}`;
  }
  m = t.match(/^(\d{2})(\d{2})$/); // MMYY
  if (m) return `${m[1]}/${m[2]}`;
  return t;
}

export function parseCards(text) {
  const out = [];
  for (const raw of normalizeCardsText(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split('|').map((s) => s.trim());
    const number = (p[0] || '').replace(/\D/g, '');
    if (number.length < 12 || number.length > 19) continue;   // reject garbage (e.g. a line that failed to normalise)
    const exp = normalizeExp(p[1]);
    const cvv = (p[2] || '').replace(/\D/g, '');
    const legacy = p.length >= 8; // old format had name at index 3
    out.push({
      number,
      exp,
      cvv,
      name: legacy ? p[3] || '' : '',
      street: legacy ? p[4] || '' : p[3] || '',
      city: legacy ? p[5] || '' : p[4] || '',
      state: legacy ? p[6] || '' : p[5] || '',
      zip: legacy ? p[7] || '' : p[6] || '',
    });
  }
  return out;
}

export function maskCard(c) {
  return `•••• ${String(c.number).slice(-4)}`;
}

export function cardsToEnv(cards) {
  return JSON.stringify(cards);
}

// ---------------------------------------------------------------------------------------------
// Auto-format raw card dumps (vice/vcc-shop style, comma OR whitespace separated) into
// our canonical line format:  number|exp|cvv|street|city|state|zip      (name/phone/email/ip dropped)
// e.g. 4147400418548390,07/30,206,Austin Dyess,2670 Shady Tree Drive,TROY,OH,45373,3162782064,...
// e.g. 4147400281311074    02/27    228    Tony St Clair    101 Lost Falls Cv    WIMBERLEY    TX    78676 ...
// ---------------------------------------------------------------------------------------------
const US_STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
// full state names (card dumps often carry "Michigan" instead of "MI" — that used to fail the parse and leak
// a concatenated-digits garbage card number into the flow)
const US_STATE_NAMES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI',
  minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH',
  'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH',
  oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD',
  tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV',
  wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC',
};
const STREET_SUFFIX = new Set('st street ave avenue rd road dr drive ln lane ct court blvd boulevard way cir circle pl place hwy highway trl trail loop pkwy parkway ter terrace sq square cv cove pt point xing crossing run pass bnd bend aly alley mnr manor est estates hls hills vw view pk park trce trace fwy freeway plz plaza rte route spur walk path pike ctr center cres crescent grv grove mdw meadow lks lakes ldg lodge vly valley vlg village jct junction sta station hts heights dw divide'.split(' '));

const onlyDigits = (s) => String(s || '').replace(/\D/g, '');
const isZip = (s) => /^\d{5}(-\d{4})?$/.test(String(s || '').trim());
const isCardNumber = (s) => /^[\d\s-]+$/.test(String(s || '').trim()) && onlyDigits(s).length >= 13 && onlyDigits(s).length <= 19;
const EXP_RE = /^(0?[1-9]|1[0-2])[\/\-](\d{2}|\d{4})$/;
const EXP_MMYY_RE = /^(0[1-9]|1[0-2])\d{2}$/;
const APT_WORDS = new Set(['apt', 'apartment', 'unit', 'ste', 'suite', 'bldg', 'fl', 'floor', 'rm', '#']);

/** Parse ONE raw card line (any supported dump format) → canonical 7-field line. Returns the line unchanged if unrecognised. */
export function normalizeCardLine(raw) {
  const line = String(raw == null ? '' : raw).trim();
  if (!line || line.startsWith('#')) return line;

  // already canonical (pipe) format → leave untouched
  if (line.includes('|')) {
    const f = line.split('|').map((s) => s.trim());
    if (f.length >= 7 && onlyDigits(f[0]).length >= 12) return line;
  }

  // comma or TAB separated → each token is a whole field; plain whitespace → word tokens
  const hasTab = line.includes('\t');
  const comma = line.includes(',') || hasTab;
  const t = line.includes(',') ? line.split(',').map((s) => s.trim()).filter(Boolean) : hasTab ? line.split('\t').map((s) => s.trim()).filter(Boolean) : line.split(/\s+/).filter(Boolean);

  // card number, expiry, cvv (scan — the dump may have any number of leading/extra fields)
  let numIdx = -1, expIdx = -1, cvvIdx = -1;
  for (let i = 0; i < t.length; i++) {
    if (numIdx < 0) { if (isCardNumber(t[i])) numIdx = i; continue; }
    if (expIdx < 0) { if (EXP_RE.test(t[i]) || EXP_MMYY_RE.test(t[i])) expIdx = i; continue; }
    if (cvvIdx < 0 && /^\d{3,4}$/.test(t[i]) && !isZip(t[i])) { cvvIdx = i; break; }
  }
  if (numIdx < 0 || expIdx < 0 || cvvIdx < 0) return line;

  const number = onlyDigits(t[numIdx]);
  const exp = normalizeExp(t[expIdx]);
  const cvv = onlyDigits(t[cvvIdx]);

  // street starts at the first house-number token after the cvv (the name before it is dropped)
  let start = -1;
  for (let i = cvvIdx + 1; i < t.length; i++) { if (/^\d/.test(t[i])) { start = i; break; } }
  if (start < 0) return line;

  // state + zip: a 2-letter US state followed (within 2 tokens) by a ZIP
  let stateIdx = -1, zipIdx = -1, stateAbbr = '';
  for (let i = start; i < t.length; i++) {
    const tok = t[i].toUpperCase().replace(/[^A-Z]/g, '');
    const plain = t[i].toUpperCase().replace(/[^A-Z ]/g, '').replace(/\s+/g, ' ').trim();
    let abbr = '';
    if (tok.length === 2 && US_STATES.has(tok)) abbr = tok;
    else if (US_STATE_NAMES[plain.toLowerCase()]) abbr = US_STATE_NAMES[plain.toLowerCase()];
    else if (US_STATE_NAMES[plain.toLowerCase().replace(/^\s+|\s+$/g, '')]) abbr = US_STATE_NAMES[plain.toLowerCase().replace(/^\s+|\s+$/g, '')];
    if (!abbr) continue;
    for (let j = i + 1; j < Math.min(i + 3, t.length); j++) { if (isZip(t[j])) { stateIdx = i; zipIdx = j; stateAbbr = abbr; break; } }
    if (stateIdx >= 0) break;
  }
  if (stateIdx < 0) return line;

  let street = '', city = '';
  if (comma) {
    // each token is a whole field: street field at `start`, the field right before the state is the city
    street = t[start];
    city = stateIdx - 1 > start ? t[stateIdx - 1] : '';
  } else {
    // whitespace dump: the street ends at the first street-suffix word (St/Ave/Rd/Dr/Ln/Cv/...), the rest is the city
    let sEnd = -1;
    for (let i = start; i < stateIdx; i++) {
      const w = t[i].toLowerCase().replace(/[^a-z]/g, '');
      if (STREET_SUFFIX.has(w)) { sEnd = i; break; }
    }
    if (sEnd < 0) sEnd = Math.max(start, stateIdx - 2);
    // include "Apt 2" / "Unit B" style continuation after the street suffix
    let j = sEnd + 1;
    while (j < stateIdx) {
      const w = t[j].toLowerCase().replace(/[^a-z0-9#]/g, '');
      if (!APT_WORDS.has(w)) break;
      j++;
      if (j < stateIdx && /^[0-9a-z-]+$/i.test(t[j])) j++;
      sEnd = j - 1;
    }
    street = t.slice(start, sEnd + 1).join(' ');
    city = t.slice(sEnd + 1, stateIdx).join(' ');
    if (!city && sEnd >= start) { city = t[stateIdx - 1] || ''; street = t.slice(start, stateIdx - 1).join(' '); }
  }
  street = street.replace(/\s+/g, ' ').trim();
  city = city.replace(/\s+/g, ' ').trim();
  const state = stateAbbr || t[stateIdx].toUpperCase().replace(/[^A-Z]/g, '');
  const zip = t[zipIdx].trim();
  if (!number || !exp || !street || !state || !zip) return line;
  return `${number}|${exp}|${cvv}|${street}|${city}|${state}|${zip}`;
}

/** Normalise a whole cards box (bulk paste, any mix of formats). Empty lines are preserved. */
export function normalizeCardsText(text) {
  return String(text == null ? '' : text)
    .split(/\r?\n/)
    .map((l) => normalizeCardLine(l))
    .join('\n');
}
