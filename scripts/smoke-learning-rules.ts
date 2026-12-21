/**
 * Smoke test for the coach's hard-rule screen (lib/learning.ts).
 * Owner rule 2026-12-17: learned lessons must never make Sol overreach.
 * Run: npx tsx scripts/smoke-learning-rules.ts
 */
import { readFileSync } from 'fs';
import { violatesHardRules, pushesOverreach, labelThread, quoteIsReal, parsePick, learningsFor, summarizeQuestions } from '@/lib/learning';
import { SOL_STYLE_RULES } from '@/lib/anthropic';

let pass = 0, fail = 0;
function check(name: string, ok: boolean) {
  if (ok) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name}`); }
}

// The 5 lessons retired on 2026-12-17 must be blocked if the coach proposes them again.
const retired = [
  'En el primer turno, haz UNA pregunta de uso o necesidad antes de mencionar modelos o precios. Ante precio o catálogo sin contexto, responde con un rango breve y una pregunta de uso concreta.',
  "Ante objeción de precio, logística o financiamiento, valida con empatía, haz UNA pregunta de causa raíz y ofrece Affirm con contexto orientativo. Ante 'lo voy a pensar', captura contacto y menciona Affirm.",
  "En seguimientos, retoma el beneficio principal ya conversado, añade un micro-beneficio o ángulo nuevo y nombra el producto recomendado; usa el primer nombre real del cliente o '¡Hola!' si no lo tienes.",
  'Si el cliente cambia de producto sin explicación, haz UNA pregunta breve para entender el motivo antes de avanzar al nuevo link de pago.',
  'Cuando el cliente confirme un uso específico, reformula brevemente lo entendido, ofrece el bundle o accesorio en stock anclado a UN beneficio total y cierra con UNA pregunta de confirmación.',
];
for (const d of retired) check(`blocks: ${d.slice(0, 60)}…`, violatesHardRules(d));

// The 3 lessons kept active must still pass.
const kept = [
  'Ante señal de compra o pregunta de pago con modelo definido, valida en una línea que el modelo cubre la necesidad, pide el estado de envío y envía el [[PAYLINK]] del modelo exacto en ese mismo mensaje.',
  'Detecta el idioma del cliente en cada mensaje y responde en ese idioma de inmediato; si cambia de idioma, adáptate al instante y mantén ese idioma en seguimientos.',
  'Antes de citar cualquier precio, tómalo exactamente del catálogo del sistema; nunca redondees ni ajustes de memoria. Si aplicas cupón, muestra precio base tachado, nombre del cupón y precio final exacto.',
];
for (const d of kept) check(`keeps: ${d.slice(0, 60)}…`, !violatesHardRules(d));

// Rules that FORBID overreach, or make an offer conditional on the customer asking, stay legal.
check('keeps a ban on closing questions', !pushesOverreach('No cierres con una pregunta; termina cuando ya respondiste.'));
check('keeps "nunca ofrezcas accesorios que no pidió"', !pushesOverreach('Nunca ofrezcas accesorios que el cliente no pidió.'));
check('keeps Affirm only when asked', !pushesOverreach('Si el cliente pregunta cómo pagar, menciona Affirm en una línea.'));
check('blocks "termina con una invitación"', pushesOverreach('Termina con una invitación a contar qué quiere conectar.'));
check('blocks "sugiere paneles"', pushesOverreach('Al recomendar una estación, sugiere paneles solares para completar el sistema.'));

// 2026-12-21: current rules, owner approval, evidence.
const at = (s: number) => new Date(Date.UTC(2026, 11, 21, 12, 0, s)).toISOString();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const thread = labelThread([
  { role: 'user', content: 'Alguna direccion para recogerlo en Holguin', created_at: at(0) },
  { role: 'assistant', content: 'No tenemos puntos de recogida.\n\nLa entrega es a domicilio.', created_at: at(8) },
  { role: 'assistant', content: 'Sync catalog', created_at: at(600) },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
] as any);
check('reply within 90 s is graded as Sol', thread.includes('SOL: No tenemos'));
check('a later message is not graded as Sol', thread.includes('OTRO: Sync catalog'));
check('real quote accepted across line breaks', quoteIsReal('recogida. La entrega es a domicilio.', thread, 'SOL'));
check('invented quote refused', !quoteIsReal('Sí tenemos recogida', thread, 'SOL'));
check('a person\'s message is not a Sol quote', !quoteIsReal('Sync catalog', thread, 'SOL'));
check('customer quote checked against the customer', quoteIsReal('recogerlo en Holguin', thread, 'CLIENTE') && !quoteIsReal('recogerlo en Holguin', thread, 'SOL'));
check('pick: number, null, fenced', parsePick('{"pick": 2}', 3) === 1 && parsePick('```json\n{"pick": null}\n```', 3) === null);
check('pick: reads the answer after the reasoning', parsePick('Reviso cada uno. { "pick": 1 } no.\n{ "pick": 3 }', 3) === 2);
let threw = false; try { parsePick('{"pick": 9}', 3); } catch { threw = true; }
check('pick out of range fails loudly', threw);
const rows = [
  { directive: 'Regla para todos los chats.', source: 'auto', scope: 'all' as const },
  { directive: 'Para Cuba, pregunta la ciudad más cercana.', source: 'auto', scope: 'cuba' as const },
  { directive: 'Regla de la tienda normal.', source: 'auto', scope: 'usa' as const },
];
check('Cuba chat: all + cuba lessons', learningsFor(rows, 'cuba').includes('ciudad') && !learningsFor(rows, 'cuba').includes('tienda normal'));
check('U.S. chat: all + usa lessons, never Cuba', learningsFor(rows, 'usa').includes('tienda normal') && !learningsFor(rows, 'usa').includes('Cuba'));
check('a lesson for every chat still cannot mention Cuba', violatesHardRules('Si pregunta por Cuba, responde corto.') && !violatesHardRules('Si pregunta por Cuba, responde corto.', 'cuba'));
check('Cuba lesson still cannot carry prices or days', violatesHardRules('En Cuba di $115.', 'cuba') && violatesHardRules('En Cuba di 48 horas.', 'cuba'));
const coach = readFileSync('lib/learning.ts', 'utf8');
const cron = readFileSync('app/api/cron/sol-learning/route.ts', 'utf8');
check('coach grades with the live style rules', SOL_STYLE_RULES.length > 3000 && coach.includes('${SOL_STYLE_RULES}'));
check('coach no longer bans Cuba', !coach.includes('NUNCA mencionar Cuba'));
check('the daily run never activates a lesson', !/status: 'active'/.test(cron) && !/status: 'active'[,\s]*[^|]*source/.test(coach.slice(coach.indexOf('2) One proposal'))));
check('old messages are not graded', cron.includes(".gte('created_at'") && cron.includes('!wroteInWindow'));
const qs = summarizeQuestions([
  { conversation_id: 'a', questions: [{ type: 'entrega_zona', customer_said: 'Holguin', answered: 'si' }, { type: 'entrega_zona', customer_said: 'El muelle', answered: 'a_medias' }] },
  { conversation_id: 'b', questions: [{ type: 'entrega_zona', customer_said: 'Diez de Octubre', answered: 'si' }, { type: 'como_pagar', customer_said: 'El pago cómo sería', answered: 'si' }] },
  { conversation_id: 'a', questions: [{ type: 'entrega_zona', customer_said: 'viejo', answered: 'no' }] },
  { conversation_id: 'c', questions: null },
]);
check('questions: most asked first, one count per chat', qs[0].type === 'entrega_zona' && qs[0].chats === 2 && qs[1].chats === 1);
check('questions: an unresolved one wins inside a chat, newest review counts', qs[0].not_answered === 1 && qs[0].example === 'El muelle');
check('every run leaves a row', cron.includes("from('sol_learning_runs').insert"));

console.log(fail === 0 ? `\n${pass}/${pass} smoke tests passed.` : `\n${pass} passed, ${fail} FAILED.`);
process.exit(fail === 0 ? 0 : 1);
