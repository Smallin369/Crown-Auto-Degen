// Pre-flight balance / quota checks for the services a new session depends on.
import { loadSettings } from './vision.mjs';
import { balance as pvaBalance } from './pvadeals.mjs';
import { account as zfAccount, isConfigured as zfConfigured } from './zerofraud.mjs';

const NUMBER_PRICE_FALLBACK = 0.45; // STR number ≈ $0.45 (settings.pvadeals.numberPriceCents overrides)

export async function pvadealsSummary(settings) {
  const s = settings || loadSettings();
  try {
    const b = await pvaBalance(s);
    const credits = Number(b?.credits ?? 0);
    const price = s.pvadeals?.numberPriceCents ? s.pvadeals.numberPriceCents / 100 : NUMBER_PRICE_FALLBACK;
    const enough = credits >= price;
    return { ok: true, credits, price, enough, text: `pvadeals $${credits.toFixed(2)} (number ≈ $${price.toFixed(2)})${enough ? '' : ' ⚠ LOW — top up before starting'}` };
  } catch (e) {
    return { ok: false, credits: 0, price: NUMBER_PRICE_FALLBACK, enough: false, text: `pvadeals balance check failed: ${e.message}` };
  }
}

export async function zerofraudSummary(settings) {
  const s = settings || loadSettings();
  if (!zfConfigured(s)) return { ok: false, text: 'zerofraud apiKey not set' };
  try {
    const a = await zfAccount(s);
    const q = a.mailboxQuota || {};
    const remaining = Number(q.remaining ?? 0);
    const limit = Number(q.limit ?? 0);
    const cents = Number(a.balanceCents ?? 0);
    const overage = Number(a.mailboxQuota ? (a.mailboxOverageCents ?? 10) : 10);
    const outOfFree = remaining <= 0;
    const canOverage = cents >= overage;
    const warn = outOfFree && !canOverage ? ' ⚠ NO MAILBOXES LEFT — top up' : '';
    const plan = a.planTier || '?';
    const exp = a.planExpiresAt ? ` exp ${String(a.planExpiresAt).slice(0, 10)}` : '';
    return {
      ok: true, plan, remaining, limit, cents, text:
        `zerofraud ${plan}${exp} · mailboxes ${remaining}/${limit} free · $${(cents / 100).toFixed(2)} credit${outOfFree ? ` (overage $${(overage / 100).toFixed(2)}/mailbox)` : ''}${warn}`,
    };
  } catch (e) {
    return { ok: false, text: `zerofraud balance check failed: ${e.message}` };
  }
}

export async function checkBalances(settings) {
  const s = settings || loadSettings();
  const [pva, zf] = await Promise.all([pvadealsSummary(s), zerofraudSummary(s)]);
  return { pva, zf, lines: [`[bal] ${pva.text}`, `[bal] ${zf.text}`], okForSession: pva.ok && pva.enough && zf.ok };
}
