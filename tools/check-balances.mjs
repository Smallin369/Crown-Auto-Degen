#!/usr/bin/env node
// Prints the current pvadeals + zerofraud balances/quotas (called by the GUI on every session start).
import { checkBalances } from '../lib/balances.mjs';

const r = await checkBalances();
for (const l of r.lines) console.log(l);
if (!r.okForSession) console.log('[bal] ⚠ one or more services are not ready');
process.exit(0);
