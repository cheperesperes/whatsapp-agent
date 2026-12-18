/**
 * AI disclosure on Sol's first reply (owner 2026-12-17).
 * Run: npx tsx scripts/smoke-ai-disclosure.ts
 */
import { readFileSync } from 'fs';
import { ensureFirstReplyDisclosure, hasAiDisclosure } from '@/lib/ai-disclosure';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

// Real first replies from the 2026-12-17 self-check that had no introduction.
const r1 = ensureFirstReplyDisclosure('Con una nevera sola, la PECRON F1000LFP le aguanta de 8 a 12 horas.', true, 'es');
check('adds the Spanish line before a plain first reply', r1.added && r1.text.startsWith('Soy Sol, la asistente virtual de Oiikon. Con una nevera sola'));
const r2 = ensureFirstReplyDisclosure('¡Hola! La F1000LFP cuesta $369.00 USD.', true, 'es');
check('keeps the greeting first', r2.added && r2.text === '¡Hola! Soy Sol, la asistente virtual de Oiikon. La F1000LFP cuesta $369.00 USD.');
const r3 = ensureFirstReplyDisclosure('The F1000LFP is $369.00 with free shipping.', true, 'en');
check('English line for English replies', r3.added && r3.text.startsWith("I'm Sol, Oiikon's virtual assistant. The F1000LFP"));
const r4 = ensureFirstReplyDisclosure('1. Deje la nevera.\n2. Cocine en ratos cortos.', true, 'es');
check('a list starts on its own line', r4.added && r4.text.startsWith('Soy Sol, la asistente virtual de Oiikon.\n\n1. Deje'));

// Never twice, never on later replies.
const ok1 = '¡Hola! Soy Sol, la asistente virtual de Oiikon 😊 Dígame qué le gustaría saber y se lo explico.';
check('already disclosed → unchanged', !ensureFirstReplyDisclosure(ok1, true, 'es').added);
check('English already disclosed → unchanged', !ensureFirstReplyDisclosure("Hi, I'm Sol, Oiikon's virtual assistant.", true, 'en').added);
check('later reply → unchanged', !ensureFirstReplyDisclosure('La F1000LFP cuesta $369.00 USD.', false, 'es').added);
check('empty reply → unchanged', !ensureFirstReplyDisclosure('', true, 'es').added);
check('detector sees "asistente virtual"', hasAiDisclosure('Soy Sol, la asistente virtual de Oiikon'));

// Wired into both channels.
check('WhatsApp webhook uses it', readFileSync('app/api/webhook/route.ts', 'utf8').includes('ensureFirstReplyDisclosure('));
check('web chat uses it', readFileSync('app/api/chat/route.ts', 'utf8').includes('ensureFirstReplyDisclosure('));

console.log(fail === 0 ? `\n${pass}/${pass} smoke tests passed.` : `\n${pass} passed, ${fail} FAILED.`);
process.exit(fail === 0 ? 0 : 1);
