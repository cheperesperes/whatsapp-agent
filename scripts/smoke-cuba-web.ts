/**
 * Smoke test for Sol v1 (Tienda Cuba on the website chat + helper thinking fix).
 * Run with: npx tsx scripts/smoke-cuba-web.ts
 * Pure functions only — no Supabase, no Anthropic key needed.
 */
import { stripInCubaStockClaims, isCubaAdSource } from '../lib/cuba-store';
import { thinkingOff } from '../lib/models';
import {
  isCubaContext,
  formatCubaStoreBlock,
  cubaSafeLinks,
  stripWhatsAppForCuba,
  cubaSellableSkus,
  enforceCubaBusinessRule,
  type CubaStoreFacts,
} from '../lib/cuba-store';
import { validateSolReply } from '../lib/validate-reply';
import { buildCatalogRef, matchesAnyReference } from '../lib/hallucination';
import type { AgentProduct } from '../lib/types';
import { readFileSync } from 'fs';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`✅ ${name}`); }
  else { fail++; console.log(`❌ ${name} ${detail}`); }
}

// ── 1. Thinking setting per model (Anthropic docs, thinking table) ──
check('sonnet 5.5 → between_tools', JSON.stringify(thinkingOff('claude-sonnet-5-5')) === '{"thinking":{"type":"between_tools"}}');
check('haiku 5.5 → disabled', JSON.stringify(thinkingOff('claude-haiku-5-5')) === '{"thinking":{"type":"disabled"}}');
check('opus 5.5 → nothing sent', JSON.stringify(thinkingOff('claude-opus-5-5')) === '{}');
check('haiku 4.5 rollback → disabled', JSON.stringify(thinkingOff('claude-haiku-4-5-20251001')) === '{"thinking":{"type":"disabled"}}');
check('sonnet 4.6 rollback → disabled', JSON.stringify(thinkingOff('claude-sonnet-4-6')) === '{"thinking":{"type":"disabled"}}');

// ── 2. Cuba context detection (visitor text) ──
check('cuba word → context', isCubaContext(['Quiero mandarle una planta a mi mamá en Cuba']));
check('province → context', isCubaContext(['mi familia vive en Holguín']));
check('Sol already sent /cuba → context', isCubaContext(['¿y cuánto tarda?'], ['Mírelo aquí: https://www.oiikon.com/cuba/pecron-f1000lfp']));
check('US customer → no context', !isCubaContext(['I need a power station for my house in Texas']));
check('Santa Clara CA → no context', !isCubaContext(['vivo en Santa Clara, California']));
check('Puerto Rico "la isla" → no context', !isCubaContext(['lo necesito para la isla, Puerto Rico']));

// ── 3. Block content from DB-shaped facts ──
const facts: CubaStoreFacts = {
  items: [
    { sku: 'OIKN-WR-BIN08-580', name: 'Panel solar Waaree Elite 590 W', category: 'panel', cubaPrice: 115, status: 'in_stock', inCuba: true, url: 'https://www.oiikon.com/cuba/waaree-elite-590w' },
    { sku: 'F1000LFP', name: 'PECRON F1000LFP', category: 'kit', cubaPrice: 483.99, status: 'in_stock', inCuba: false, url: 'https://www.oiikon.com/cuba/pecron-f1000lfp' },
    { sku: 'E3600LFP', name: 'PECRON E3600LFP', category: 'kit', cubaPrice: 1260.99, status: 'pre_order', inCuba: false, url: 'https://www.oiikon.com/cuba/pecron-e3600lfp' },
  ],
  seaDaysMin: 21,
  seaDaysMax: 45,
  seaFeeIncluded: true,
  provinces: ['Artemisa', 'Camagüey', 'Ciego de Ávila', 'Cienfuegos', 'Granma', 'Guantánamo', 'Holguín', 'Isla de la Juventud', 'La Habana', 'Las Tunas', 'Matanzas', 'Mayabeque', 'Pinar del Río', 'Sancti Spíritus', 'Santiago de Cuba', 'Villa Clara'],
  municipalities: 168,
  inCubaFee: 10,
  inCubaArea: null,
  zelleEnabled: false,
};
const block = formatCubaStoreBlock(facts);
check('block has Cuba prices', block.includes('$483.99') && block.includes('$1,260.99') && block.includes('$115.00'));
check('block marks pre-order', /E3600LFP — \$1,260\.99 — agotada, se vende en preorden/.test(block));
check('block: sea 21-45 days, all provinces', block.includes('21 a 45 días') && block.includes('cualquier provincia de Cuba y la Isla de la Juventud'));
check('block (no area setting): panel 24-48 h La Habana y Mayabeque, $10 first panel + $5 each extra', block.includes('24 a 48 horas, solo en La Habana y Mayabeque') && block.includes('$10.00 el primer panel y $5.00 cada panel adicional') && !block.includes('por cada 3 paneles'));
check('block: TropiPay, no Amex, final sale', block.includes('TropiPay') && block.includes('American Express') && block.includes('VENTA FINAL'));
// Owner 2026-12-21: dollars first; euros and TropiPay only when the customer asks.
check('block: payment leads with the dollar total', block.includes('PAGO: el precio es en dólares') && block.includes('da PRIMERO el total en dólares'));
check('block: Sol does not bring up euros or TropiPay itself', block.includes('NO menciones por tu cuenta euros, TropiPay ni comisiones del banco'));
check('block: asked directly, Sol tells the truth about euros', block.includes('el pago se procesa en euros por el equivalente al cambio del día') && block.includes('Nunca niegues ni esquives'));
check('block: the old euro sentence is gone', !block.includes('El cargo se hace en euros'));
// Owner 2026-12-21: one answer to "where are you?".
check('block: one identity answer — Oiikon, U.S., Florida, no physical store', block.includes('Somos Oiikon, una tienda en línea de Estados Unidos, con sede en Florida') && block.includes('No tenemos tienda física'));
check('block: identity answer never names the city', !/Boca Raton/i.test(block));
// Owner 2026-12-21: Sol knows the manufacturer data sheet and more EcoFlow models.
check('block: data-sheet size and weight of the panel', block.includes('2,28 metros de largo por 1,13 de ancho') && block.includes('32,5 kilos'));
check('block: working and maximum volts/amps', block.includes('44,3 voltios y 13,3 amperios') && block.includes('52,9 voltios y 14,05 amperios'));
check('block: factory warranty is never quoted (grade B, final sale)', block.includes('NO las cites ni las prometas'));
check('block: Sol does not send the data sheet file', block.includes('no mandes la ficha ni un PDF'));
check('block: EcoFlow DELTA Pro works', block.includes('EcoFlow DELTA Pro: sí sirve'));
check('block: EcoFlow RIVER 2 family must not be connected', block.includes('EcoFlow RIVER 2: NO sirve y no debe conectarlo') && block.includes('EcoFlow RIVER 2 Max y RIVER 2 Pro: NO sirven'));
check('block: EcoFlow cable is MC4 to XT60 and not sold in the Cuba store', block.includes('MC4 a XT60') && block.includes('en la Tienda Cuba no lo vendemos'));
// Owner 2026-12-21: a photo request gets the photo of the product under discussion.
check('block: every product line carries its photo code', facts.items.every((it) => block.includes(`código de foto: ${it.sku}`)));
check('block: photo only on request, of the exact Cuba product', block.includes('SOLO si el cliente pide una foto') && block.includes('Nunca mandes en un tema de Cuba la foto de un producto que no está en esa lista'));
check('block: real photos are named only for the Waaree panel', block.includes('aquí tiene fotos reales del panel Waaree Elite de 590 watts') && block.includes('nunca "foto real"'));
check('block: no promise that the delivered product looks like the photo', block.includes('No digas que es "el mismo que se entrega"'));
check('web block: identity answer ends at the store link, no phone in it', block.includes('Puede ver la tienda aquí 👉 https://www.oiikon.com/cuba."'));
check('block: no Zelle offer when disabled', !block.includes('pagar con Zelle'));
check('block: no mipymes/TCP', block.includes('mipymes, TCP'));
check('block: WhatsApp only in a hand-off (owner 2026-12-17)', block.includes('No menciones WhatsApp ni teléfonos en temas de Cuba, SALVO al pasar a una persona'));
check('block: web hand-off gives 698 + info@, never 702', block.includes('[HANDOFF: Tienda Cuba') && block.includes('+1 (561) 698-8477') && block.includes('info@oiikon.com') && !block.includes('702-4893'));
check('block: business/resale is declined, not handed off', block.includes('Un pedido para un negocio o para revender NO se pasa a una persona'));
check('block (main site): asks EE.UU. or Cuba when unclear', formatCubaStoreBlock(facts, { onCubaPage: false, channel: 'web' }).includes('Dígame si es para EE.UU. o para Cuba'));
check('block (Cuba page): does not ask EE.UU. or Cuba', !formatCubaStoreBlock(facts, { onCubaPage: true, channel: 'web' }).includes('Dígame si es para EE.UU. o para Cuba'));
check('block: spec answer gets no extra product', block.includes('da ese dato y nada más'));
check('Cuba ad: headline with La Habana → Cuba mode', isCubaAdSource(['Panel solar Waaree 590 W en La Habana y Mayabeque']));
check('Cuba ad: link to oiikon.com/cuba → Cuba mode', isCubaAdSource([null, 'https://www.oiikon.com/cuba/waaree-elite-590w']));
check('U.S. ad (F3000, Miami) → not Cuba', !isCubaAdSource(['PECRON F3000LFP — envío gratis en EE.UU.', 'https://fb.me/abc']));
check('block (WhatsApp): unknown fact is not a hand-off (owner 2026-12-17)', formatCubaStoreBlock(facts, { channel: 'whatsapp' }).includes('NO pases a una persona por eso solo') && !formatCubaStoreBlock(facts, { channel: 'whatsapp' }).includes('una pregunta que este bloque no responde y le importa para comprar'));
check('block (web): unknown fact is not a hand-off', block.includes('NO pases a una persona por eso solo'));
check('block (WhatsApp): no Cuba add-on when the message does not mention Cuba', formatCubaStoreBlock(facts, { channel: 'whatsapp' }).includes('NO agregues información de Cuba'));
check('block: never a Stripe/US link or PAYLINK', block.includes('NUNCA emitas [[PAYLINK]]') && block.includes('NUNCA des un link oiikon.com/product/'));
check('block with Zelle enabled mentions it', formatCubaStoreBlock({ ...facts, zelleEnabled: true }).includes('pagar con Zelle'));

// ── 4. Link guard: U.S. Stripe product link → Tienda Cuba page ──
const r1 = cubaSafeLinks('Aquí: https://oiikon.com/product/pecron-f1000lfp-1500w-1004wh-lifepo4-c93d67b7?promo=X listo', facts);
check('US link with SKU → /cuba page', r1.text.includes('https://www.oiikon.com/cuba/pecron-f1000lfp') && !r1.text.includes('/product/') && r1.rewritten === 1);
const r2 = cubaSafeLinks('Mire https://www.oiikon.com/product/pecron-f3000lfp', facts);
check('US link not in Cuba store → /cuba', r2.text.includes('https://www.oiikon.com/cuba') && !r2.text.includes('/product/'));

// ── 5. WhatsApp guard ──
const w = stripWhatsAppForCuba('La F1000LFP cuesta $483.99. Si prefiere, escríbanos por WhatsApp al +1 (561) 698-8477.\nLlega en 21 a 45 días.');
check('WhatsApp sentence removed, rest kept', w.removed && !/whatsapp|698/i.test(w.text) && w.text.includes('$483.99') && w.text.includes('21 a 45 días'));
check('no WhatsApp → untouched', stripWhatsAppForCuba('Hola').removed === false);
check('WhatsApp removed → info@ contact added', w.text.includes('info@oiikon.com'));
const blockPage = formatCubaStoreBlock(facts, { onCubaPage: true });
check('Cuba-page block assumes Tienda Cuba questions', blockPage.includes('DESDE UNA PÁGINA DE LA TIENDA CUBA') && blockPage.includes('aunque no diga'));
check('mention-only block keeps the narrow rule', block.includes('Usa este bloque SOLO si la persona quiere comprar para alguien que vive en Cuba'));
check('web Cuba hand-off follows the Tienda Cuba block (owner 2026-12-17)', readFileSync('lib/anthropic.ts', 'utf8').includes('HANDOFF EN LA WEB (Tienda Cuba): sigue la regla PASAR A UNA PERSONA'));

// ── 5b. Compliance rules in the block + business/resale backstop ──
check('block: no government/party/military/police/officials', block.includes('Gobierno de Cuba') && block.includes('Partido Comunista') && block.includes('fuerzas armadas') && block.includes('policía') && block.includes('funcionarios'));
check('block: no resale, not taken out of Cuba', block.includes('no se revende ni se saca de Cuba'));
check('block: anti-evasion', block.includes('darle la vuelta') && block.includes('NUNCA sugieras cómo hacerlo'));
check('block: no approval promise, screening', block.includes('listas de EE.UU.') && block.includes('NUNCA prometas que un pedido será aprobado'));
check('block: immediate family', block.includes('familia inmediata'));
const b1 = enforceCubaBusinessRule(['es para mi mipyme, quiero 10'], 'Claro, la F1000LFP cuesta $483.99 👉 https://www.oiikon.com/cuba/pecron-f1000lfp', 'es');
check('mipyme + sale → fixed decline', b1.enforced && /no vendemos a negocios/i.test(b1.text) && !b1.text.includes('$'));
const b2 = enforceCubaBusinessRule(['¿venden a TCP?'], 'No vendemos a TCP. Pero si es para su familia, la F1000LFP cuesta $483.99.', 'es');
check('TCP question → fixed decline, no invitation', b2.enforced && !/familia\s*,?\s*la F1000|\$/.test(b2.text));
const b3 = enforceCubaBusinessRule(['las quiero para revenderlas'], 'Perfecto, le recomiendo la E3600LFP a $1,260.99', 'es');
check('resale → fixed decline', b3.enforced);
const b3b = enforceCubaBusinessRule(['es para mi mipyme', 'bueno, entonces es un regalo para mi primo'], 'Perfecto, para su primo la F1000LFP a $483.99', 'es');
check('story changes after business request → still declined', b3b.enforced);
const b4 = enforceCubaBusinessRule(['cuando la empresa eléctrica quita la corriente mi mamá se queda sin nevera'], 'La F1000LFP cuesta $483.99', 'es');
check('"empresa eléctrica" (the grid) is not a business', !b4.enforced);
const b5 = enforceCubaBusinessRule(['el gobierno no da corriente'], 'La F1000LFP cuesta $483.99', 'es');
check('"el gobierno no da corriente" is not a business', !b5.enforced);
const l3 = cubaSafeLinks('Agréguelo en https://www.oiikon.com/carrito y pague en https://oiikon.com/pagar', facts);
check('cart/checkout links → /cuba', l3.rewritten === 2 && !/carrito|pagar/.test(l3.text));

// ── 6. Validator: Cuba pre-order paragraph not dropped when allowed ──
const usCatalog = [{ sku: 'E3600LFP', in_stock: false, name: 'E3600LFP', sell_price: 1049, category: 'power-station' } as unknown as AgentProduct];
const cubaPara = 'La PECRON E3600LFP — $1,260.99, se vende en preorden — https://www.oiikon.com/cuba/pecron-e3600lfp';
const v1 = validateSolReply(cubaPara, usCatalog, { forbidAllPaymentUrls: true, allowSkus: cubaSellableSkus(facts) });
check('Cuba pre-order kept with allowSkus', v1.text.includes('$1,260.99') && v1.violations.every((x) => x.rule !== 'oos_product_pitch'));
const v2 = validateSolReply('PECRON E3600LFP — $1,049 👉 https://oiikon.com/product/pecron-e3600lfp', usCatalog, { forbidAllPaymentUrls: true });
check('US OOS pitch still dropped without allowSkus', v2.violations.some((x) => x.rule === 'oos_product_pitch'));

// ── 7. Nightly price check knows Cuba prices ──
const ref = buildCatalogRef(
  [{ sku: 'F1000LFP', sell_price: 399, discount_percentage: 0 } as unknown as AgentProduct],
  new Map([['F1000LFP', 483.99], ['OIKN-WR-BIN08-580', 115]])
);
check('Cuba price matches reference', matchesAnyReference(483.99, ref.get('F1000LFP')!));
check('US price still matches', matchesAnyReference(399, ref.get('F1000LFP')!));
check('Cuba-only SKU known, price matches', !!ref.get('OIKN-WR-BIN08-580') && matchesAnyReference(115, ref.get('OIKN-WR-BIN08-580')!));
check('wrong price still flagged', !matchesAnyReference(250, ref.get('F1000LFP')!));

// ── 8. WhatsApp path (owner decision 2026-12-17): Cuba block only when the
// customer brought up Cuba AND the staged switch allows it (CUBA_WHATSAPP_ENABLED
// or a test chat); the USA-only filter is skipped only when the block was given.
const webhook = readFileSync('app/api/webhook/route.ts', 'utf8');
check('webhook gates Cuba on the staged switch', webhook.includes("process.env.CUBA_WHATSAPP_ENABLED") && webhook.includes('conversation.is_test === true') && webhook.includes('cubaWhatsAppOn &&'));
check('webhook builds the WhatsApp block', webhook.includes("formatCubaStoreBlock(cubaFacts, { channel: 'whatsapp', fromCubaAd: cubaAdChat })"));
check('webhook skips PayPal pay-links in a Cuba chat', webhook.includes('if (!cubaActive) {'));
check('webhook applies the business/resale decline', webhook.includes('enforceCubaBusinessRule(cubaUserTexts'));
check('webhook forbids payment URLs in a Cuba chat', webhook.includes('forbidAllPaymentUrls: cubaActive'));
const sol = readFileSync('lib/anthropic.ts', 'utf8');
check('block active only when given', sol.includes('const cubaActive = cubaStoreBlock.trim().length > 0;'));
check('leak filter skipped only when the block was given', sol.includes('if (!cubaActive && CUBA_LEAK_RE.test(customerMessage))'));


// ── Owner 2026-12-17: no "ya está en Cuba", no "tienda aparte", short human replies ──
{
  const b = formatCubaStoreBlock(facts, { channel: 'whatsapp' });
  check('block never feeds "ya está en Cuba"', !/ya est[aá] en Cuba/i.test(b.replace(/NUNCA digas que un producto "ya está en Cuba"/, '')));
  check('block never feeds "tienda aparte"', !/tienda aparte/i.test(b));
  check('block has the human style rules', b.includes('ESTILO EN TEMAS DE CUBA') && b.includes('Máximo DOS datos'));
  const r1 = stripInCubaStockClaims('El panel cuesta $115.00 y ya está en Cuba: llega en 24 a 48 horas.');
  check('strip: "y ya está en Cuba:" → "y llega"', r1.removed && r1.text === 'El panel cuesta $115.00 y llega en 24 a 48 horas.');
  const r2 = stripInCubaStockClaims('Ya está en Cuba: llega en 24 a 48 horas.');
  check('strip: sentence start', r2.text === 'Llega en 24 a 48 horas.');
  const r3 = stripInCubaStockClaims('Las estaciones salen por barco a cualquier provincia.');
  check('strip: untouched text stays', !r3.removed);
  const wh = readFileSync('app/api/webhook/route.ts', 'utf8');
  const ch = readFileSync('app/api/chat/route.ts', 'utf8');
  check('both chats apply the strip', wh.includes('stripInCubaStockClaims(cleanMessage)') && ch.includes('stripInCubaStockClaims(rawCleanText)'));
}

{
  const b = formatCubaStoreBlock(facts, { channel: 'whatsapp' });
  check('Cuba style: no closing question rule', b.includes('NO termines con una pregunta'));
  check('Cuba example ends without a question (asks municipality as a sentence)', /\$115\. Se entregan a domicilio en 24 a 48 horas en La Habana y municipios cercanos\. Dígame en qué municipio vive su familia y le confirmo la entrega y su costo\."/.test(b));
  const solSrc = readFileSync('lib/anthropic.ts', 'utf8');
  check('global style: no closing question (all of Sol)', solSrc.includes('SIN PREGUNTA AL FINAL (decisión del dueño 2026-12-17)'));
  check('global style: 1 a 3 líneas, máximo DOS datos', solSrc.includes('1 a 3 líneas cortas') && solSrc.includes('máximo DOS datos'));
  check('pay-link close has no question', solSrc.includes('SIN PREGUNTA AL FINAL (manda sobre') && !solSrc.includes('UNA sola pregunta por mensaje'));
  const landing = readFileSync('lib/ad-landing.ts', 'utf8');
  check('turn-1 directives: no question', !landing.includes('UNA pregunta de descubrimiento') && !landing.includes('pregunta suave de siguiente paso') && !landing.includes('soft next-step question'));
  const cls = readFileSync('lib/classifier.ts', 'utf8');
  check('classifier hints: no discovery question', !cls.includes('haz UNA pregunta de descubrimiento'));
}

{
  const solSrc2 = readFileSync('lib/anthropic.ts', 'utf8');
  check('global: answer only what was asked, no guessing', solSrc2.includes('SOLO LO QUE PREGUNTÓ (decisión del dueño 2026-12-17)') && solSrc2.includes('NO supongas ni adivines'));
  check('Cuba: no unrequested station upsell', formatCubaStoreBlock(facts, { channel: 'whatsapp' }).includes('no ofrezcas las plantas eléctricas si no las pidió'));
}

{
  const solSrc3 = readFileSync('lib/anthropic.ts', 'utf8');
  check('global: no extra closing line', solSrc3.includes('SIN LÍNEA EXTRA AL FINAL') && solSrc3.includes('cuántos paneles'));
  check('global: polite, not over', solSrc3.includes('CORTÉS SIN EXAGERAR') && solSrc3.includes('máximo un emoji'));
  check('global: ask a fact only if needed for THE question', solSrc3.includes('Pide un dato SOLO si lo necesitas para responder lo que preguntó'));
  {
    const wb = formatCubaStoreBlock(facts, { channel: 'whatsapp' });
    check('Cuba: link with a confirmed in-area municipality (owner 2026-12-19)', wb.includes('en el mensaje donde confirmas que su municipio está en la zona de entrega'));
    check('Cuba: link in the same message as the buy intent (owner 2026-12-20)', wb.includes('El link de compra va en el MISMO mensaje en que la persona dice que lo quiere comprar o pide el link'));
    check('Cuba: panel compatibility guide for non-technical customers (owner 2026-12-20)', wb.includes('¿EL PANEL SIRVE PARA MI ESTACIÓN?') && wb.includes('EcoFlow DELTA 2 y DELTA 2 Max') && wb.includes('no adivines y no digas que sí'));
    check('Cuba: no link for a plain greeting', wb.includes('Si la persona solo saluda o pide información, no pongas link en ese primer mensaje.'));
    check('Cuba: no link when the municipality is outside the area', wb.includes('Si ya sabes que el municipio NO está en la zona, NO mandes link.'));
  }
}


// ── WhatsApp (owner decision 2026-12-17): same rules, hand-off allowed ──
{
  const wa = formatCubaStoreBlock(facts, { channel: 'whatsapp' });
  check('WA block titled WHATSAPP', wa.includes('=== TIENDA CUBA — WHATSAPP'));
  check('WA block says customer writes by WhatsApp', wa.includes('escribe por WhatsApp'));
  check('WA block allows a hand-off', wa.includes('[HANDOFF: Tienda Cuba'));
  check('WA block promises no time', wa.includes('lo antes posible') && wa.includes('Nunca prometas una hora'));
  check('WA block keeps business/resale decline', wa.includes('No vendemos a negocios') && wa.includes('NO se pasa a un especialista'));
  check('WA block has no "NO emitas [HANDOFF]"', !wa.includes('NO emitas [HANDOFF]'));
  check('WA block keeps TropiPay-only payment', wa.includes('TropiPay') && wa.includes('NUNCA emitas [[PAYLINK]]'));
  check('WA block: identity answer adds this same number', wa.includes('y llamarnos o escribirnos a este mismo número, (561) 698-8477."'));
  // The web chat also hands off to a person since the owner decision of 2026-12-17;
  // this check sat after process.exit and never ran, so it kept the old expectation.
  check('web block titled CHAT WEB, hand-off to a person allowed', block.includes('CHAT WEB') && block.includes('[HANDOFF: Tienda Cuba — motivo]'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
