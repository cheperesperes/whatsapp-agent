// Smoke test for lib/test-chats.ts (owner 2026-12-19: test chats must not be reported as customers).
import { isTestPhone, isTestWebSession } from '../lib/test-chats';

let pass = 0, fail = 0;
function check(name: string, got: boolean, want: boolean) {
  if (got === want) pass++; else { fail++; console.log(`FAIL ${name}: got ${got}, want ${want}`); }
}

// WhatsApp
check('fictional 555', isTestPhone('+15555550001'), true);
check('fictional 555 no plus', isTestPhone('15555559001'), true);
check('Meta sample number', isTestPhone('+1 631 555 1181'), true);
check('owner line not auto', isTestPhone('+15617024893'), false);
check('store line', isTestPhone('+15616988477'), false);
check('real Miami number', isTestPhone('+17865550023'), false);
check('Cuba number', isTestPhone('+5352345678'), false);
check('empty phone', isTestPhone(null), false);

// Web
check('widget uuid', isTestWebSession('8346b892-dc75-4f2b-9d2e-6a1b2c3d4e5f'), false);
check('widget fallback', isTestWebSession('sess-s3smauna5k2-1719600000000'), false);
check('QA session', isTestWebSession('claude-verify-fr-1'), true);
check('selfcheck', isTestWebSession('selfcheck-edge-3'), true);
check('zero-cuba', isTestWebSession('zero-cuba-17794'), true);
check('soltest', isTestWebSession('soltestv1-cuba-2'), true);
check('empty session', isTestWebSession(''), false);

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
