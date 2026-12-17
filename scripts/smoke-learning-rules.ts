/**
 * Smoke test for the coach's hard-rule screen (lib/learning.ts).
 * Owner rule 2026-12-17: learned lessons must never make Sol overreach.
 * Run: npx tsx scripts/smoke-learning-rules.ts
 */
import { violatesHardRules, pushesOverreach } from '@/lib/learning';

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

console.log(fail === 0 ? `\n${pass}/${pass} smoke tests passed.` : `\n${pass} passed, ${fail} FAILED.`);
process.exit(fail === 0 ? 0 : 1);
