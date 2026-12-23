/**
 * Smoke test: one store per message, free = shipping only, no rankings
 * (owner 2026-12-23, real chat …8707). Run: npx tsx scripts/smoke-one-store.ts
 */
import { readFileSync } from 'node:fs';
import { oneStorePerReply, wantsUsDelivery, type CubaStoreFacts } from '../lib/cuba-store';
import { validateSolReply } from '../lib/validate-reply';
import { SOL_STYLE_RULES } from '../lib/anthropic';

let fails = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log((ok ? '✅ ' : '❌ ') + name + (ok || got === undefined ? '' : `\n   got: ${JSON.stringify(got)}`));
  if (!ok) fails += 1;
}
const item = (sku: string, cubaPrice: number, url: string) => ({ sku, name: `PECRON ${sku}`, category: 'kit', cubaPrice, status: 'in_stock' as const, inCuba: false, url });
const facts = {
  items: [
    item('F1000LFP', 483.99, 'https://www.oiikon.com/cuba/pecron-f1000lfp'),
    item('E1500LFP', 683.99, 'https://www.oiikon.com/cuba/pecron-e1500lfp'),
    item('E3600LFP', 1260.99, 'https://www.oiikon.com/cuba/pecron-e3600lfp'),
    item('WB12200-CU', 399, 'https://www.oiikon.com/cuba'),
  ],
} as unknown as CubaStoreFacts;
const us = [
  { sku: 'F1000LFP', slug: 'pecron-f1000lfp-1500w', price: 329, sellable: true },
  { sku: 'E1500LFP', slug: 'pecron-e1500lfp', price: 549, sellable: true },
  { sku: 'E3600LFP', slug: 'pecron-e3600lfp', price: 999, sellable: true },
];
const u = (content: string) => ({ role: 'user', content });
const s = (content: string) => ({ role: 'assistant', content });

// Where does it go?
const ASK = 'Dígame si es para su casa en EE.UU. o para alguien en Cuba y le paso el link correcto.';
const yes: Array<[string, Parameters<typeof wantsUsDelivery>[0]]> = [
  ['Shipping to the USA', [s('Is it for Havana or another province?'), u('Good morning \nShipping to the USA')]],
  ['envío a Texas', [u('Hacen envío a Texas?')]],
  ['para mi casa aquí en Florida', [u('Es para mi casa aquí en Florida')]],
  ['"I\'m in USA" after U.S. or Cuba?', [s('¿Es para su van aquí en EE.UU. o para la de un familiar en Cuba?'), u("I'm in USA. Me parece muy pesado")]],
  ['a bare state after our question', [s('Dígame en qué estado de EE.UU. lo recibiría y le paso el link.'), u('Texas')]],
  ['"para mi casa" after our question', [s(ASK), u('Para mi casa')]],
  ['"es para mí" after our question', [s(ASK), u('es para mí')]],
  ['still U.S. two messages later', [u('Shipping to the USA'), s('ok'), u('Paseme modelos')]],
];
for (const [n, h] of yes) check(`U.S. delivery: ${n}`, wantsUsDelivery(h));
const no: Array<[string, Parameters<typeof wantsUsDelivery>[0]]> = [
  ['the real chat (A Venezuela)', [u('¡Hola! Quiero más información'), s('…para su familia en Cuba.'), u('A Venezuela'), s('Si usted vive en EE.UU., …'), u('Ok para cercado de fincas solar tiene'), u('Paseme modelos')]],
  ['Vivo en Miami', [u('Vivo en Miami')]],
  ['Vivo en Estados Unidos', [u('Yo vivo en Estados Unidos')]],
  ['pago desde EE.UU.', [u('Puedo pagar desde EE.UU.?')]],
  ['U.S. buyer, family in Cuba', [u('Estoy en Florida, es para mi mamá en Cuba')]],
  ['U.S. first, Cuba later', [u('Shipping to the USA'), u('No, mejor para mi familia en Holguín')]],
  ['a Cuban province after our question', [s('¿Es para EE.UU. o para Cuba?'), u('Para Matanzas')]],
  ['"para mi casa" without our question', [s('¡Hola!'), u('Para mi casa')]],
  ['"para mi mamá" after our question', [s(ASK), u('Para mi mamá')]],
  ['"para alguien en Cuba" after our question', [s(ASK), u('para alguien en Cuba')]],
  ['empty', []],
];
for (const [n, h] of no) check(`not U.S. delivery: ${n}`, !wantsUsDelivery(h));

// The real message, as Sol wrote it.
const real = 'Con gusto. Estas son las que tenemos (envío gratis en EE.UU.):\n\n🔋 *PECRON F1000LFP* — *$329.00 USD*\n👉 https://oiikon.com/product/pecron-f1000lfp-1500w\n\n⚡ *PECRON E1500LFP* — *$549.00 USD*\n👉 https://oiikon.com/product/pecron-e1500lfp\n\nDígame la marca de su cercador.';
const held = oneStorePerReply(real, facts, us, false);
check('unknown place + U.S. offer: no link of any store', held.action === 'held_links' && !/oiikon\.com/.test(held.text) && !held.text.includes('👉'), held);
check('…prices stay and Sol asks U.S. or Cuba', held.text.includes('$329.00') && held.text.endsWith('Dígame si es para su casa en EE.UU. o para alguien en Cuba y le paso el link correcto.'), held.text);
const kept = oneStorePerReply(real, facts, us, true);
check('U.S. delivery: U.S. links untouched', kept.text === real, kept);
const mixed = real.replace(/https:\/\/oiikon\.com\/product\/pecron-f1000lfp-1500w/, 'https://www.oiikon.com/cuba/pecron-f1000lfp');
check('U.S. delivery: a Cuba link next to a U.S. price becomes the U.S. link', oneStorePerReply(mixed, facts, us, true).text === real);

const cuba = 'La F1000LFP cuesta $329.\n\nhttps://oiikon.com/product/pecron-f1000lfp-1500w';
const fixed = oneStorePerReply(cuba, facts, us, false);
check('Cuba chat with the U.S. price: Cuba link AND Cuba price', fixed.text === 'La F1000LFP cuesta $483.99.\n\nhttps://www.oiikon.com/cuba/pecron-f1000lfp', fixed);
const good = 'La F1000LFP cuesta $483.99.\n\nhttps://www.oiikon.com/cuba/pecron-f1000lfp';
check('a correct Cuba answer is not touched', oneStorePerReply(good, facts, us, false).text === good && oneStorePerReply(good, facts, us, true).text === good);
check('a U.S. cart link in a Cuba chat still goes to the Cuba store', oneStorePerReply('Pague en https://oiikon.com/pagar', facts, us, false).text === 'Pague en https://www.oiikon.com/cuba');
check('thousands: $999 becomes $1,260.99', oneStorePerReply('La E3600LFP: $999.00 https://www.oiikon.com/cuba/pecron-e3600lfp', facts, us, false).text.includes('$1,260.99'));
check('another number is never changed', oneStorePerReply('F1000LFP $3290 https://www.oiikon.com/cuba/pecron-f1000lfp', facts, us, false).text.includes('$3290'));

// Free = shipping only.
const f = (t: string) => validateSolReply(t, []).text;
check('"le dejamos el equipo gratis" is fixed', f('Si usted vive en EE.UU., le dejamos el equipo gratis en su dirección aquí.') === 'Si usted vive en EE.UU., le dejamos el equipo con envío gratis en su dirección aquí.');
for (const t of ['El envío es gratis en EE.UU.', 'No tenemos equipos gratis.', 'El premio del sorteo es una estación gratis.', 'El equipo con envío gratis cuesta $329.']) check(`untouched: ${t}`, f(t) === t, f(t));

// Sol is told the destination in both channels.
for (const r of ['app/api/webhook/route.ts', 'app/api/chat/route.ts']) {
  const src = readFileSync(r, 'utf8');
  check(`${r}: U.S. destination directive + link check`, src.includes('(usDelivery ? US_DELIVERY_DIRECTIVE') && src.includes('usProductsFor(products), usDelivery,'));
}

// Rankings.
const prompt = readFileSync('AGENT_PROMPT.md', 'utf8');
check('the menu no longer says "los más pedidos"', !prompt.includes('Estos son los más pedidos'));
check('style rules: no rankings, one store, free = shipping', ['SIN RANKINGS', 'UNA SOLA TIENDA', 'GRATIS ES SOLO'].every((x) => SOL_STYLE_RULES.includes(x)));
check('Cuba ad: the price is in the first reply (chat …3409)', !SOL_STYLE_RULES.includes('antes de dar precios') && SOL_STYLE_RULES.includes('desde la primera respuesta') && readFileSync('lib/cuba-store.ts', 'utf8').includes('SIEMPRE con su precio en dólares'));
console.log(fails === 0 ? '\nall passed' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
