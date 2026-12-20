/**
 * Smoke test for lib/followup.ts.
 * Verifies pure draft builder + model extraction + detection patterns.
 * Exits 0 on success, 1 on any failure.
 *
 * Run from worktree root: npx tsx scripts/smoke-followup.ts
 */
import {
  buildFollowupDraft,
  buildQuoteNudgeDraft,
  quoteMarket,
  personWroteAfterLastInbound,
  buildPaylinkNudgeDraft,
  findCheckoutIntent,
  ACCEPT_RE,
  extractProductModel,
  formatFirstName,
  hasPriorFollowup,
  isInCurrentWindow,
  FOLLOWUP_MARKER_PATTERNS,
} from '../lib/followup';
import { buildOrderGuard } from '../lib/followup-orders';

let passes = 0;
let fails = 0;

function green(s: string) {
  return `\x1b[32m${s}\x1b[0m`;
}
function red(s: string) {
  return `\x1b[31m${s}\x1b[0m`;
}
function dim(s: string) {
  return `\x1b[2m${s}\x1b[0m`;
}

function check(name: string, got: unknown, want: unknown) {
  const ok = got === want;
  if (ok) {
    console.log(green('  PASS') + ' ' + name);
    passes += 1;
    return;
  }
  console.log(red('  FAIL') + ' ' + name);
  console.log(dim('    want: ' + JSON.stringify(want)));
  console.log(dim('    got:  ' + JSON.stringify(got)));
  fails += 1;
}

function checkTrue(name: string, got: boolean) {
  check(name, got, true);
}

// ── extractProductModel ────────────────────────────────────────

check('PECRON E1500LFP', extractProductModel('te recomiendo el PECRON E1500LFP por $469'), 'E1500LFP');
check('E3600LFP bare', extractProductModel('E3600LFP cubre toda la casa'), 'E3600LFP');
check('F3000LFP', extractProductModel('F3000LFP'), 'F3000LFP');
check('E500LFP', extractProductModel('E500LFP es el más pequeño'), 'E500LFP');
check('DELTA 2 Max', extractProductModel('EcoFlow DELTA 2 Max'), 'DELTA 2');
check('no model → null', extractProductModel('hola, gracias'), null);
check('empty → null', extractProductModel(''), null);

// ── formatFirstName ────────────────────────────────────────────

check('Carlos Pérez → Carlos', formatFirstName('Carlos Pérez'), 'Carlos');
check('CARLOS → Carlos', formatFirstName('CARLOS'), 'Carlos');
check('carlos → Carlos', formatFirstName('carlos'), 'Carlos');
check('  Juan  → Juan', formatFirstName('  Juan  '), 'Juan');
check('null → empty', formatFirstName(null), '');
check('undefined → empty', formatFirstName(undefined), '');
check('empty → empty', formatFirstName(''), '');
check('Maria José González → Maria', formatFirstName('Maria José González'), 'Maria');

// ── buildFollowupDraft: Spanish ────────────────────────────────

const esWithModelAndName = buildFollowupDraft({
  customerName: 'Carlos Pérez',
  lastAssistantContent:
    'Le recomiendo el E1500LFP — https://oiikon.com/product/pecron-e1500lfp',
  language: 'es',
});
checkTrue('ES+name+model: starts with Hola Carlos,', esWithModelAndName.startsWith('Hola Carlos, '));
checkTrue('ES+name+model: contains E1500LFP', esWithModelAndName.includes('E1500LFP'));
checkTrue('ES+name+model: has template phrase', esWithModelAndName.includes('quería ver si pudo revisar'));
checkTrue('ES+name+model: has closing question', esWithModelAndName.includes('¿Alguna duda'));
checkTrue(
  'ES+name+model: triggers followup detector',
  FOLLOWUP_MARKER_PATTERNS.some((p) => p.test(esWithModelAndName))
);

const esNoName = buildFollowupDraft({
  customerName: null,
  lastAssistantContent: 'Le recomiendo el E1500LFP',
  language: 'es',
});
checkTrue('ES no-name: starts with Hola,', esNoName.startsWith('Hola, '));
checkTrue('ES no-name: still has model', esNoName.includes('E1500LFP'));

const esNoModel = buildFollowupDraft({
  customerName: 'Ana',
  lastAssistantContent: 'Gracias por su interés, aquí más info sobre productos.',
  language: 'es',
});
checkTrue('ES no-model: falls back to vague phrase', esNoModel.includes('lo que le compartí'));
checkTrue('ES no-model: still greets Ana', esNoModel.startsWith('Hola Ana, '));

// ── buildFollowupDraft: English ────────────────────────────────

const enWithModelAndName = buildFollowupDraft({
  customerName: 'Carlos',
  lastAssistantContent: 'I recommend the E1500LFP — https://oiikon.com/product/pecron-e1500lfp',
  language: 'en',
});
checkTrue('EN+name+model: starts with Hi Carlos,', enWithModelAndName.startsWith('Hi Carlos, '));
checkTrue('EN+name+model: has template phrase', enWithModelAndName.includes('just checking in on'));
checkTrue('EN+name+model: has E1500LFP', enWithModelAndName.includes('E1500LFP'));
checkTrue('EN+name+model: has closing question', enWithModelAndName.includes('Any questions'));
checkTrue(
  'EN+name+model: triggers followup detector',
  FOLLOWUP_MARKER_PATTERNS.some((p) => p.test(enWithModelAndName))
);

const enNoName = buildFollowupDraft({
  customerName: null,
  lastAssistantContent: 'The DELTA 2 is great for your needs',
  language: 'en',
});
checkTrue('EN no-name: starts with Hi,', enNoName.startsWith('Hi, '));
checkTrue('EN no-name: extracts DELTA 2', enNoName.includes('DELTA 2'));

// ── hasPriorFollowup ──────────────────────────────────────────

checkTrue(
  'prior followup detected in ES message',
  hasPriorFollowup([
    { content: 'Hola Carlos, quería ver si pudo revisar el E1500LFP' },
  ])
);
checkTrue(
  'prior followup detected in EN message',
  hasPriorFollowup([
    { content: 'Hi Carlos, just checking in on the E1500LFP' },
  ])
);
check(
  'no prior followup: clean history',
  hasPriorFollowup([
    { content: 'Hola, aquí tiene el link para ordenar' },
    { content: 'Le recomiendo el E1500LFP' },
  ]),
  false
);
check(
  'no prior followup: empty',
  hasPriorFollowup([]),
  false
);

// ── Guardrail: drafts never contain `**` / `~~` / markdown tables ──
// Hand-rolled check to avoid a cross-branch dependency on lib/whatsapp-format.ts.
// If any future template change accidentally uses Markdown-style formatting,
// this catches it before it hits production.
check('ES draft: no double-asterisk', /\*\*/.test(esWithModelAndName), false);
check('ES draft: no double-tilde', /~~/.test(esWithModelAndName), false);
check('EN draft: no double-asterisk', /\*\*/.test(enWithModelAndName), false);
check('EN draft: no double-tilde', /~~/.test(enWithModelAndName), false);

// ── Conversation window (owner 2026-12-19) ────────────────────
// Real case: customer quoted in June, wrote about something else on Dec 19 —
// the June quote/nudge must not count for the Dec 19 window.
const lastInbound = '2026-12-19T05:01:06Z';
check('window: June quote is outside', isInCurrentWindow('2026-06-11T00:01:00Z', lastInbound), false);
check('window: June nudge does not count', isInCurrentWindow('2026-06-11T18:01:00Z', lastInbound), false);
check('window: quote right after the inbound is inside', isInCurrentWindow('2026-12-19T05:01:09Z', lastInbound), true);
check('window: nudge later the same day is inside', isInCurrentWindow('2026-12-19T13:05:32Z', lastInbound), true);

// ── Payment check after the customer says yes (owner 2026-12-20) ──
// Chat tails are NEWEST FIRST, the newest message is Sol's.
const A = (content: string) => ({ role: 'assistant', content });
const U = (content: string) => ({ role: 'user', content });
const quote = 'El E3600LFP está en *$949 USD* · envío gratis en EE.UU.\n\n👉 https://oiikon.com/product/pecron-e3600lfp\n\n¿Se lo dejo listo?';
// Real chat 2026-06-27: price + link, "Ok", Sol asks something, silence.
const okAfterQuote = findCheckoutIntent([A('¡Perfecto! ¿A qué estado se lo enviamos?'), U('Ok'), A(quote), U('El precio')]);
check('yes after a quote link: intent', okAfterQuote?.why, 'accepted');
check('yes after a quote link: store link kept', okAfterQuote?.link, 'https://oiikon.com/product/pecron-e3600lfp');
// Real chat 2026-06-29: "Si", then the server-built checkout message.
const serverLink = findCheckoutIntent([A('¡Perfecto! 👇\n\n💳 Pago seguro — elija cómo pagar (tarjeta / Affirm a meses / Apple Pay / Google Pay / PayPal, sin cuenta):\nhttps://oiikon.com/product/pecron-f3000lfp\n\nPago protegido.'), U('Si')]);
check('checkout message last: intent', serverLink?.why, 'checkout_link_last');
check('checkout message last: link', serverLink?.link, 'https://oiikon.com/product/pecron-f3000lfp');
// Old PayPal link: intent, but the token is never sent again.
const paypal = findCheckoutIntent([A('💳 Tu link de pago seguro:\nhttps://www.paypal.com/checkoutnow?token=4U243622EF306081S'), U('Siiiiii')]);
check('paypal link last: intent', paypal?.why, 'checkout_link_last');
check('paypal link: not sent again', paypal?.link, null);
// Tienda Cuba link + how do I pay.
const cuba = findCheckoutIntent([A('Se paga con Visa o Mastercard en la misma página.'), U('Y como sería el pago'), A('El panel cuesta $115.\n\nhttps://www.oiikon.com/cuba/waaree-elite-590w'), U('Hola')]);
check('cuba link + how do I pay: intent', cuba?.why, 'accepted');
check('cuba link kept', cuba?.link, 'https://www.oiikon.com/cuba/waaree-elite-590w');
// NOT an intent: a quote and silence, a question, an objection, no link at all.
check('quote then silence: no intent', findCheckoutIntent([A(quote), U('El precio')]), null);
check('question after quote: no intent', findCheckoutIntent([A('Dura casi 2 días.'), U('ok y cuánto dura?'), A(quote)]), null);
check('objection: no intent', findCheckoutIntent([A('Entiendo.'), U('Ok pero es muy caro'), A(quote)]), null);
check('yes with no link sent: no intent', findCheckoutIntent([A('¿A qué estado se lo enviamos?'), U('Ok'), A('Tenemos varios modelos.')]), null);
for (const yes of ['Ok', 'ok.', 'Sí', 'Siiiiii', 'Si por favor', 'Dale', 'yes', 'Ok 👍', 'manda el link', 'Mándame el link', 'Y como sería el pago', 'how do I pay', 'lo quiero', 'te hago el pedido hoy']) {
  check(`accept: "${yes}"`, ACCEPT_RE.test(yes), true);
}
for (const no of ['Ok pero es muy caro', 'sí, ¿y cuánto dura?', 'no', 'lo voy a pensar', 'gracias', 'cuánto cuesta', 'okay what about shipping']) {
  check(`not an accept: "${no}"`, ACCEPT_RE.test(no), false);
}
// ── USA vs Cuba (owner 2026-12-20) ──
check('usa market from a product link', okAfterQuote?.market, 'usa');
check('cuba market from a Tienda Cuba link', cuba?.market, 'cuba');
const cubaLinkMsg = 'El panel cuesta $115.\n\nhttps://www.oiikon.com/cuba/waaree-elite-590w';
// Sol first quoted the U.S. store, then the Tienda Cuba: only the Cuba link goes out.
const switched = findCheckoutIntent([A('Con gusto.'), U('Ok'), A(cubaLinkMsg), U('es para Cuba'), A(quote), U('precio')]);
check('switched to Cuba: market', switched?.market, 'cuba');
check('switched to Cuba: Cuba link, never the U.S. one', switched?.link, 'https://www.oiikon.com/cuba/waaree-elite-590w');
// The other way round: Cuba first, then a U.S. address.
const toUsa = findCheckoutIntent([A('Listo.'), U('Ok'), A(quote), U('mejor a mi casa en Miami'), A(cubaLinkMsg)]);
check('switched to USA: market', toUsa?.market, 'usa');
check('switched to USA: product link, never the Cuba one', toUsa?.link, 'https://oiikon.com/product/pecron-e3600lfp');
// A chat from a Cuba ad whose newest link is a U.S. product link: no nudge.
check('Cuba ad chat with a U.S. link: no intent', findCheckoutIntent([A('¿A qué estado?'), U('Ok'), A(quote)], { cubaChat: true }), null);
check('Cuba ad chat with a Cuba link: intent', findCheckoutIntent([A('Con gusto.'), U('Ok'), A(cubaLinkMsg)], { cubaChat: true })?.market, 'cuba');
const cubaNudge = buildPaylinkNudgeDraft({ customerName: 'Hector Garcia', lastAssistantContent: cubaLinkMsg, language: 'es', link: 'https://www.oiikon.com/cuba/waaree-elite-590w', market: 'cuba' });
check('Cuba nudge: says Visa o Mastercard', /Visa o Mastercard/.test(cubaNudge), true);
check('Cuba nudge: no PayPal, Affirm or "link de pago"', /paypal|affirm|link de pago|oiikon\.com\/product/i.test(cubaNudge), false);
check('Cuba nudge: ends with the Cuba link', cubaNudge.endsWith('\n\nhttps://www.oiikon.com/cuba/waaree-elite-590w'), true);
check('Cuba nudge: counted as a follow-up', hasPriorFollowup([{ content: cubaNudge }]), true);
check('Cuba nudge EN: counted as a follow-up', hasPriorFollowup([{ content: buildPaylinkNudgeDraft({ customerName: null, lastAssistantContent: cubaLinkMsg, language: 'en', market: 'cuba' }) }]), true);
const usaNudge = buildPaylinkNudgeDraft({ customerName: 'Pablo', lastAssistantContent: quote, language: 'es', link: okAfterQuote?.link, market: 'usa' });
check('USA nudge: no Cuba link or wording', /oiikon\.com\/cuba|Tienda Cuba/i.test(usaNudge), false);
// Real chat 2026-12-19: "Ok" to Sol's goodbye, with a link further up: not a yes to buy.
check('Ok to a goodbye: no intent', findCheckoutIntent([A('Gracias, Alberto, que esté muy bien. 😊'), U('Ok'), A('Entendido, Alberto. Cuando quiera retomarlo, aquí estoy. 😊'), U('Ok'), A(cubaLinkMsg), U('Yo quiero 3')]), null);
// Yes first, then Sol sends the Cuba link (no checkout lead-in in Cuba mode).
check('yes, then Sol sends the link: intent', findCheckoutIntent([A(cubaLinkMsg), U('lo quiero'), A('El panel cuesta $115.')])?.why, 'accepted');
const again = buildPaylinkNudgeDraft({ customerName: 'Pablo', lastAssistantContent: quote, language: 'es', link: 'https://oiikon.com/product/pecron-e3600lfp' });
check('nudge: link on its own last line', again.endsWith('\n\nhttps://oiikon.com/product/pecron-e3600lfp'), true);
check('nudge: counted as a follow-up (never sent twice)', hasPriorFollowup([{ content: again }]), true);
check('nudge without link: unchanged text', /\n/.test(buildPaylinkNudgeDraft({ customerName: null, lastAssistantContent: quote, language: 'es' })), false);

// ── Tienda Cuba quotes get follow-ups too (owner 2026-12-20) ──
const cubaPriceOnly = 'El panel solar Waaree Elite de 590 watts cuesta $115. Dígame en qué municipio vive su familia y le confirmo la entrega y su costo.';
check('U.S. product link = usa quote', quoteMarket(quote), 'usa');
check('Tienda Cuba link = cuba quote', quoteMarket(cubaLinkMsg), 'cuba');
check('price in a Cuba-ad chat = cuba quote', quoteMarket(cubaPriceOnly, { cubaChat: true }), 'cuba');
check('price with no link outside a Cuba-ad chat = not a quote', quoteMarket(cubaPriceOnly), null);
check('greeting in a Cuba-ad chat = not a quote', quoteMarket('¡Hola! Soy Sol. Dígame qué le gustaría saber.', { cubaChat: true }), null);
check('U.S. link in a Cuba-ad chat stays usa', quoteMarket(quote, { cubaChat: true }), 'usa');
const cubaQuoteNudge = buildQuoteNudgeDraft({ customerName: 'Hector Garcia', lastAssistantContent: cubaPriceOnly, language: 'es', market: 'cuba' });
check('Cuba quote nudge: no U.S. payment words', /paypal|affirm|link de pago|oiikon\.com\/product|\$/i.test(cubaQuoteNudge), false);
check('Cuba quote nudge: says Cuba', /para Cuba/.test(cubaQuoteNudge), true);
const cubaDayAfter = buildFollowupDraft({ customerName: null, lastAssistantContent: cubaPriceOnly, language: 'es', market: 'cuba' });
check('Cuba day-after: counted as a follow-up', hasPriorFollowup([{ content: cubaDayAfter }]), true);
check('Cuba day-after EN: counted as a follow-up', hasPriorFollowup([{ content: buildFollowupDraft({ customerName: null, lastAssistantContent: cubaPriceOnly, language: 'en', market: 'cuba' }) }]), true);
check('U.S. quote nudge unchanged', /E3600LFP/.test(buildQuoteNudgeDraft({ customerName: null, lastAssistantContent: quote, language: 'es' })), true);
// Order guard: buyer phone optional on Cuba orders.
const guard = buildOrderGuard([
  { customer_phone: '+5351234567', sender_phone: '', is_ship_to_cuba: true, is_test: false, created_at: '2026-12-20T12:00:00Z' },
  { customer_phone: '+13055550101', sender_phone: null, is_ship_to_cuba: false, is_test: false, created_at: '2026-12-20T12:00:00Z' },
  { customer_phone: '+5359999999', sender_phone: '+1 (786) 555-0199', is_ship_to_cuba: true, is_test: false, created_at: '2026-12-20T13:00:00Z' },
]);
check('guard: U.S. order by phone', guard.hasOrder('+1 305 555 0101'), true);
check('guard: Cuba order by buyer phone', guard.hasOrder('+17865550199'), true);
check('guard: no order for a stranger', guard.hasOrder('+14075550000'), false);
check('guard: Cuba order with no buyer phone after the last message = maybe theirs', guard.cubaOrderMaybeTheirs('+14075550000', '2026-12-20T11:00:00Z'), true);
check('guard: only another buyer\'s Cuba order since = not theirs', guard.cubaOrderMaybeTheirs('+14075550000', '2026-12-20T12:30:00Z'), false);
check('guard: Cuba order before the last message = not counted', guard.cubaOrderMaybeTheirs('+14075550000', '2026-12-20T14:00:00Z'), false);

// ── No automated follow-up on top of a person's message (owner 2026-12-20) ──
const inbound = '2026-12-19T19:46:00Z';
const M = (role: string, created_at: string) => ({ role, created_at });
check('Sol answered within seconds: not a person', personWroteAfterLastInbound([M('assistant', '2026-12-19T19:46:09Z'), M('user', inbound)], inbound), false);
check('a message 13 h later, not in the ledger: a person wrote', personWroteAfterLastInbound([M('assistant', '2026-12-20T08:40:00Z'), M('assistant', '2026-12-19T19:46:09Z'), M('user', inbound)], inbound), true);
check('same message, but it is our own nudge (ledger): not a person', personWroteAfterLastInbound([M('assistant', '2026-12-20T08:40:00Z'), M('user', inbound)], inbound, ['2026-12-20T08:40:02Z']), false);
check('a nudge AND a later person message: a person wrote', personWroteAfterLastInbound([M('assistant', '2026-12-20T12:00:00Z'), M('assistant', '2026-12-20T08:40:00Z'), M('user', inbound)], inbound, ['2026-12-20T08:40:02Z']), true);
check('messages before the last inbound do not count', personWroteAfterLastInbound([M('user', inbound), M('assistant', '2026-12-19T10:00:00Z')], inbound), false);

// ── Summary ───────────────────────────────────────────────────

console.log();
if (fails === 0) {
  console.log(green(`${passes}/${passes} smoke tests passed.`));
  process.exit(0);
} else {
  console.log(red(`${passes} passed, ${fails} FAILED.`));
  process.exit(1);
}
