/**
 * Owner rules 2026-12-17 that live in prompt text: checks they are present.
 * Run: npx tsx scripts/smoke-style-rules.ts
 */
import { readFileSync } from 'fs';
import { formatCubaStoreBlock } from '@/lib/cuba-store';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };
const anth = readFileSync('lib/anthropic.ts', 'utf8');
const agent = readFileSync('AGENT_PROMPT.md', 'utf8');
const coach = readFileSync('lib/learning.ts', 'utf8');

check('style: teaches when asked (up to 6 lines)', anth.includes('ENSEÑA SI LO PIDE') && anth.includes('hasta 6 líneas'));
check('style: short-reply rule points to the teaching exception', anth.includes('salvo cuando pide que le expliques'));
check('style: hand off on time', anth.includes('PASA A UNA PERSONA A TIEMPO'));
check('style: no closing question', anth.includes('SIN PREGUNTA AL FINAL'));
check('style: a missing fact is not a hand-off', anth.includes('Un dato que no tienes NO es motivo de traspaso'));
check('AGENT_PROMPT: hard rule 1 no longer hands off on unknown facts', !agent.includes('[HANDOFF: información no verificada]') && agent.includes('unless the customer then asks for that person'));
check('AGENT_PROMPT: educate only when asked, no upsell', agent.includes('EDUCATE when they ASK') && agent.includes('never as an upsell'));
check('AGENT_PROMPT: fridge uses the catalog range', agent.includes('nevera sola ~X–Y h'));
check('coach: a requested explanation is not penalized', coach.includes('una explicación clara de hasta 6 líneas es CORRECTA'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const facts: any = { items: [], seaDays: '21 a 45 días', inCubaFee: 10, zelleEnabled: false };
let cuba = '';
try { cuba = formatCubaStoreBlock(facts); } catch { cuba = readFileSync('lib/cuba-store.ts', 'utf8'); }
check('Cuba block: teaches when asked', cuba.includes('Si pide que le expliques o enseñes'));

console.log(fail === 0 ? `\n${pass}/${pass} smoke tests passed.` : `\n${pass} passed, ${fail} FAILED.`);
process.exit(fail === 0 ? 0 : 1);
