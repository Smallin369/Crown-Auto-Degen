// CLI bridge for the GUI: node tools/zf.mjs account | quick [domain] | wait-link <address> [timeoutSec]
import { loadSettings } from '../lib/vision.mjs';
import * as zf from '../lib/zerofraud.mjs';

const settings = loadSettings();
const cmd = process.argv[2] || 'account';
try {
  if (cmd === 'account') {
    const a = await zf.account(settings);
    console.log(JSON.stringify(a));
  } else if (cmd === 'quick') {
    const m = await zf.quickMailbox(settings, { domain: process.argv[3] });
    if (!m.address) { console.log('ERR ' + JSON.stringify(m.raw).slice(0, 200)); process.exit(2); }
    console.log('ADDRESS ' + m.address);
  } else if (cmd === 'wait-link') {
    const addr = process.argv[3];
    const timeoutSec = Number(process.argv[4] || 150);
    const link = await zf.waitForConfirmationLink(settings, addr, { timeoutMs: timeoutSec * 1000, onTick: (t) => process.stderr.write('tick ' + JSON.stringify(t) + '\n') });
    console.log('LINK ' + link);
  } else {
    console.log('usage: zf.mjs account|quick [domain]|wait-link <address> [timeoutSec]');
  }
} catch (e) {
  console.log('ERR ' + e.message);
  process.exit(2);
}
