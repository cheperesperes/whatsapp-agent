/**
 * Follow-up message builder for silent warm leads.
 *
 * Background: AGENT_PROMPT.md lines 868-882 claim the system schedules a
 * single gentle nudge 18-24h after a customer receives a full quote
 * (price + link + photo) and goes silent. In practice, no such cron
 * existed — the prompt promised behavior the code didn't deliver, and
 * ~20% of warm leads who would have responded to a nudge never got one.
 * This module is the missing piece.
 *
 * Policy: ONE follow-up, ever. WhatsApp Business Policy only allows
 * free-form messages inside a 24-hour window from the customer's last
 * message. We target 18-24h to stay safely inside that window. After
 * that, it's customer silence final. Respecting that is required for
 * the WhatsApp Business account and — per research Sol itself cites —
 * a second nudge causes opt-outs and hurts the brand.
 *
 * Content template mirrors the prompt's own "Plantilla español/inglés"
 * at lines 875/878 so the customer sees a message that matches what
 * Sol promised it would send.
 */

export interface FollowupInput {
  customerName: string | null;
  lastAssistantContent: string;
  language: 'es' | 'en';
  /** 'cuba' = Tienda Cuba wording (no model guess, no "link de pago"). */
  market?: 'usa' | 'cuba';
}

// Pay-link nudge supports the four languages Sol speaks (es/en/fr/ht).
export type NudgeLanguage = 'es' | 'en' | 'fr' | 'ht';

export interface PaylinkNudgeInput {
  customerName: string | null;
  lastAssistantContent: string;
  language: NudgeLanguage;
  /** Store link to send again, on its own line. */
  link?: string | null;
  /** 'cuba' = Tienda Cuba wording (Visa/Mastercard on oiikon.com/cuba). */
  market?: BuyMarket;
}

/**
 * Regex patterns that match our own follow-up templates. Used to detect
 * whether a prior follow-up has already been sent on this conversation,
 * so the cron never double-nudges.
 *
 * We avoid a dedicated schema column because the templates are distinctive
 * enough ("quería ver si pudo revisar" / "just checking in on") that false
 * positives are near-zero. Sol's normal replies don't use these phrases.
 *
 * The pay-link-nudge openers are included here on purpose: a lead that got
 * a pay-link nudge must NOT also get the generic 18-24h follow-up (that
 * would be two nudges — the exact thing the one-nudge policy forbids).
 * Both crons call hasPriorFollowup, so either nudge suppresses the other.
 */
export const FOLLOWUP_MARKER_PATTERNS: RegExp[] = [
  /quería ver si pudo revisar/i,
  /just checking in on/i,
  // pay-link nudge openers (es/en/fr/ht)
  /¿alguna duda con el pago/i,
  /any questions about (your )?checkout/i,
  /une question sur le paiement/i,
  /èske ou gen kesyon sou peman/i,
];

/**
 * Try to pull a concrete product model identifier from the last assistant
 * message, so the follow-up reads "...el E1500LFP que le recomendé" rather
 * than the vague "...lo que le compartí".
 *
 * Pattern: PECRON/EcoFlow/etc naming ({letter}{3-4 digits}{optional suffix})
 * covers E500LFP, E1000LFP, E1500LFP, E3600LFP, F3000LFP, DELTA, etc.
 * Returns null if no clear model is found; caller falls back to a
 * model-agnostic line.
 */
export function extractProductModel(text: string): string | null {
  if (!text) return null;
  // PECRON-style: "E1500LFP", "F3000LFP" (letter + 3-4 digits + optional suffix)
  const pecronMatch = text.match(/\b([EF]\d{3,4}[A-Z]{0,5})\b/);
  if (pecronMatch) return pecronMatch[1].toUpperCase();
  // EcoFlow-style: "DELTA 2 Max", "DELTA Pro" (word after brand name)
  const deltaMatch = text.match(/\b(DELTA\s+(?:PRO|MAX|\d))\b/i);
  if (deltaMatch) return deltaMatch[1].toUpperCase();
  return null;
}

/**
 * Clean up a display_name before using it in a greeting. Handles:
 *   - Multi-part names → first word only ("Carlos Pérez" → "Carlos")
 *   - ALL CAPS → title case ("CARLOS" → "Carlos")
 *   - Leading/trailing whitespace
 *
 * Returns empty string if name is null/empty — caller falls back to
 * a no-name greeting.
 */
const NAME_JUNK = /(pinga|verga|poll[ao]n?|put[ao]|mierd|cabr[oó]n|singa[od]|co[ñn]o|cojon|chocha|papay[ao]|joder|carajo|fuck|shit|bitch|dick|pussy|penis|sexy?|xxx|porn)/i;

export function formatFirstName(name: string | null | undefined): string {
  if (!name) return '';
  const first = name.trim().split(/\s+/)[0] ?? '';
  if (!first) return '';
  // Junk screen: WhatsApp display names are user-set and can be handles,
  // emojis, numbers or vulgar jokes ("elpanamopinga"). If the first token
  // doesn't look like a real given name, return '' so callers use the
  // generic salutation instead of echoing it at the customer.
  if (!/^[\p{L}'’-]+$/u.test(first)) return '';
  if (first.length < 2 || first.length > 16) return '';
  if (NAME_JUNK.test(first)) return '';
  // Articles/titles as first token ("El Diablo", "Sr Gómez") read wrong in a
  // greeting — fall back to the generic salutation.
  if (/^(el|la|los|las|the|de|del|sr|sra|mr|mrs|dr)$/i.test(first)) return '';
  // Title-case: first char upper, rest lower.
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/**
 * Build a follow-up message, language-aware, model-aware when possible.
 * Matches the templates promised in AGENT_PROMPT.md.
 */
export function buildFollowupDraft(input: FollowupInput): string {
  const { customerName, lastAssistantContent, language } = input;
  const model = extractProductModel(lastAssistantContent);
  const first = formatFirstName(customerName);

  if (input.market === 'cuba') {
    return language === 'en'
      ? `${first ? `Hi ${first}, ` : 'Hi, '}just checking in on what I shared for Cuba. Any questions I can clear up? No pressure — happy to help whenever you're ready. 😊`
      : `${first ? `Hola ${first}, ` : 'Hola, '}quería ver si pudo revisar lo que le compartí para Cuba. ¿Alguna duda que le pueda aclarar? Sin compromiso — aquí estoy cuando guste. 😊`;
  }

  if (language === 'en') {
    const greeting = first ? `Hi ${first}, ` : 'Hi, ';
    const subject = model
      ? `the ${model} I shared yesterday`
      : 'what I shared yesterday';
    return `${greeting}just checking in on ${subject}. Any questions I can clear up? No pressure — happy to help whenever you're ready. 😊`;
  }

  const greeting = first ? `Hola ${first}, ` : 'Hola, ';
  const subject = model
    ? `el ${model} que le recomendé`
    : 'lo que le compartí';
  return `${greeting}quería ver si pudo revisar ${subject}. ¿Alguna duda que le pueda aclarar? Sin compromiso — aquí estoy cuando guste. 😊`;
}

/**
 * Owner 2026-12-19: a nudge belongs to ONE conversation window — the time since
 * the customer's last message. A quote or a nudge from an older chat (a
 * customer who wrote in June and again today) must not be followed up, and an
 * old nudge must not count as "touch 1" that unlocks a second one months later.
 */
export function isInCurrentWindow(createdAt: string, lastInboundAt: string): boolean {
  return Date.parse(createdAt) >= Date.parse(lastInboundAt);
}

/**
 * True if any of the last N assistant messages look like a follow-up we
 * already sent. Caller passes the raw message rows in any order — we only
 * care whether at least one matches the marker patterns.
 */
export function hasPriorFollowup(
  assistantMessages: Array<{ content: string }>
): boolean {
  return assistantMessages.some((m) =>
    FOLLOWUP_MARKER_PATTERNS.some((p) => p.test(m.content))
  );
}

/**
 * Detect that Sol's message actually delivered a PayPal pay-link — the
 * trigger for the pay-link-abandonment nudge. Matches ONLY the real hosted
 * PayPal URL. Must NOT match the localized "link de pago seguro" / "secure
 * pay link" lead-in phrases, because the SOFT FAILURE fallback (sent when
 * buildPayLink fails — OOS SKU, PayPal error) contains those exact phrases
 * but NO url; matching them would nudge a customer about a link that was
 * never delivered. A successful send always contains the checkoutnow URL.
 */
export const PAYLINK_SENT_RE = /paypal\.com\/checkoutnow|checkoutnow\?token=/i;

/**
 * Owner 2026-12-20 ("follow the Ok"): since 2026-06-28 a close is the store's
 * own link (product page or Tienda Cuba), not a PayPal checkoutnow URL, so
 * PAYLINK_SENT_RE stopped matching and the payment-help nudge never fired
 * again. A buy link is now any of the three.
 */
export const BUY_LINK_RE =
  /https?:\/\/(?:www\.)?paypal\.com\/checkoutnow\S*|https?:\/\/(?:www\.)?oiikon\.com\/(?:(?:en\/)?product\/[^\s)]+|cuba(?:\/[^\s)]*)?)/i;

/** Sol's own "this is your checkout" lead-in, built by the server on a buy signal. */
const CHECKOUT_LEADIN_RE = /💳\s*(Pago seguro|Secure checkout)|👉\s*Secure checkout|link de pago seguro|secure pay(ment)? link/i;

/**
 * The customer's whole message says yes or asks how to pay. Whole-message on
 * purpose: "ok pero es muy caro" or "sí, ¿y cuánto dura?" is a question, not a yes.
 */
export const ACCEPT_RE =
  /^\s*(?:(?:ok(?:ay|ey)?|oki|va|vale|dale|listo|perfecto|de acuerdo|est[aá] bien|bueno|s[ií]+|claro|por favor|yes|yep|yeah|sure|please|great|perfect|sounds good|👍|👌)[\s,.!¡]*)+$|(?:m[aá]nda(?:me|melo)?|env[ií]a(?:me|melo)?|p[aá]sa(?:me|melo)?|send(?: me)?)\b.{0,25}\blink\b|\b(?:c[oó]mo (?:ser[ií]a|es|hago|se hace|puedo hacer) (?:el |la )?(?:pago|compra|pedido)|c[oó]mo (?:pago|compro|lo compro|lo pago)|how (?:do|can) i (?:pay|buy|order))\b|\b(?:lo quiero|la quiero|los quiero|quiero comprar(?:lo|la)?|quiero pagar|te hago el pedido|hago el pedido|voy a comprar(?:lo|la)?|i(?:'ll| will) take it|i want to buy|i want it)\b/i;

export type BuyMarket = 'usa' | 'cuba';

const CUBA_LINK_RE = /https?:\/\/(?:www\.)?oiikon\.com\/cuba(?:\/[^\s)]*)?/i;
const USA_LINK_RE = /https?:\/\/(?:www\.)?oiikon\.com\/(?:en\/)?product\/[^\s)]+/i;
const trimUrl = (u: string) => u.replace(/[.,;:!?]+$/, '');

export interface CheckoutIntent {
  /** Which store the customer is buying from: decided by the newest buy link
   * Sol sent (Tienda Cuba link = 'cuba'; product page or PayPal = 'usa'). */
  market: BuyMarket;
  /** Store link of THAT market to send again (never a PayPal token: those
   * expire; never a link of the other store). */
  link: string | null;
  /** Sol's message that carried the link (for the product model). */
  linkMessage: string;
  why: 'accepted' | 'checkout_link_last';
}

/**
 * Did the customer get as far as "yes / how do I pay" with a buy link in
 * hand, and then go quiet? `msgs` is the chat tail, NEWEST FIRST, and the
 * caller has already checked that the newest message is Sol's.
 *  - 'accepted': the customer's last message is a yes or a how-do-I-pay, and
 *    it answers Sol's message with the buy link (or Sol sent the link right
 *    after it).
 *  - 'checkout_link_last': Sol's newest message is the server-built checkout
 *    message (sent only on a buy signal) or a PayPal link.
 * A plain quote with a product link and no yes from the customer is NOT a
 * checkout intent: that is the quote nudge's case.
 *
 * USA vs Cuba (owner 2026-12-20: "make sure we have built in the correct
 * payment link with the USA vs Cuba"): the two stores have different links,
 * prices and payment. The market is the one of the NEWEST buy link, and only
 * a link of that market is sent again. `cubaChat` (the chat came from a Cuba
 * ad) with a U.S. link as the newest one is a mismatch: no intent, no nudge.
 */
export function findCheckoutIntent(
  msgs: Array<{ role: string; content: string }>,
  opts: { cubaChat?: boolean } = {}
): CheckoutIntent | null {
  const assistant = msgs.filter((m) => m.role === 'assistant');
  const newest = assistant[0];
  const hasLink = (m?: { content: string }) => !!m && BUY_LINK_RE.test(m.content);
  const build = (m: { content: string }, why: CheckoutIntent['why']): CheckoutIntent | null => {
    // A message can carry both kinds only by mistake; Cuba wins so a U.S. link
    // is never sent into a Cuba purchase.
    const cubaUrl = m.content.match(CUBA_LINK_RE)?.[0];
    const usaUrl = m.content.match(USA_LINK_RE)?.[0];
    const market: BuyMarket = cubaUrl ? 'cuba' : 'usa';
    if (opts.cubaChat && market === 'usa') return null;
    const link = market === 'cuba' ? trimUrl(cubaUrl!) : usaUrl ? trimUrl(usaUrl) : null;
    return { market, link, linkMessage: m.content, why };
  };
  if (hasLink(newest) && (PAYLINK_SENT_RE.test(newest.content) || CHECKOUT_LEADIN_RE.test(newest.content))) {
    return build(newest, 'checkout_link_last');
  }
  // The yes must be about the link: either Sol's newest message (sent after
  // the yes) carries it, or the yes answers the message that carried it. An
  // "Ok" to Sol's goodbye with an old link further up is NOT a yes to buy
  // (real chat 2026-12-19: "Cuando quiera retomarlo, aquí estoy." → "Ok").
  const iUser = msgs.findIndex((m) => m.role === 'user');
  if (iUser === -1 || !ACCEPT_RE.test(msgs[iUser].content.trim())) return null;
  if (hasLink(newest)) return build(newest, 'accepted');
  const answered = msgs.slice(iUser + 1).find((m) => m.role === 'assistant');
  if (hasLink(answered)) return build(answered!, 'accepted');
  return null;
}

/**
 * Build the pay-link-abandonment nudge: the customer asked to buy, Sol sent
 * a pay-link, and they went quiet without paying. Framed as PAYMENT HELP,
 * never "you didn't pay" — we assume friction or a question, not reluctance.
 * Language-aware (es/en/fr/ht); model-aware when the SKU is recoverable.
 * One nudge only (the shared FOLLOWUP_MARKER_PATTERNS enforce that across
 * both crons).
 */
export function buildPaylinkNudgeDraft(input: PaylinkNudgeInput): string {
  const base = buildPaylinkNudgeText(input);
  // The link goes on its own line (WhatsApp only makes it clickable that way).
  return input.link ? `${base}\n\n${input.link}` : base;
}

function buildPaylinkNudgeText(input: PaylinkNudgeInput): string {
  const { customerName, lastAssistantContent, language } = input;
  const model = extractProductModel(lastAssistantContent);
  const first = formatFirstName(customerName);

  // Tienda Cuba: its own payment (card on oiikon.com/cuba), never "link de
  // pago", PayPal or Affirm. Spanish unless the customer writes in English.
  if (input.market === 'cuba') {
    if (language === 'en') {
      const g = first ? `Hi ${first}, ` : 'Hi, ';
      return `${g}any questions about your checkout for your order to Cuba? You pay with Visa or Mastercard on the Cuba store page — I'm here if anything came up or you'd like help finishing it. 😊`;
    }
    const g = first ? `Hola ${first}, ` : 'Hola, ';
    return `${g}¿alguna duda con el pago de su pedido para Cuba? Se paga con Visa o Mastercard en la página de la Tienda Cuba — aquí estoy si surgió algo o si quiere que le ayude a completarlo. 😊`;
  }

  if (language === 'en') {
    const g = first ? `Hi ${first}, ` : 'Hi, ';
    const what = model ? `the ${model}` : 'your order';
    return `${g}any questions about your checkout for ${what}? Your secure payment link is still active — I'm here if anything came up or you'd like help wrapping it up. 😊`;
  }
  if (language === 'fr') {
    const g = first ? `Bonjour ${first}, ` : 'Bonjour, ';
    const what = model ? `le ${model}` : 'votre commande';
    return `${g}une question sur le paiement de ${what} ? Votre lien de paiement sécurisé est toujours actif — je suis là si quelque chose bloque ou si vous voulez de l'aide pour finaliser. 😊`;
  }
  if (language === 'ht') {
    const g = first ? `Bonjou ${first}, ` : 'Bonjou, ';
    const what = model ? `${model} la` : 'kòmand ou an';
    return `${g}èske ou gen kesyon sou peman ${what}? Lyen peman sekirize ou an toujou aktif — mwen la si gen yon bagay ki bloke oswa si ou vle èd pou fini l. 😊`;
  }
  const g = first ? `Hola ${first}, ` : 'Hola, ';
  const what = model ? `el ${model}` : 'su pedido';
  return `${g}¿alguna duda con el pago de ${what}? Su link de pago seguro sigue activo — aquí estoy si surgió algo o si quiere que le ayude a completarlo. 😊`;
}

// ════════════════════════════════════════════════════════════════════════════
// Sales-pipeline nudge ladder (2026-06-11)
//
// A top seller follows a quoted lead more than once. The ladder, all inside
// the WhatsApp 24h free-form window measured from the CUSTOMER's last
// message:
//
//   touch 1 (2-6h)   quote_nudge        — quoted, went quiet same evening
//                    paylink_nudge      — pay-link sent, didn't pay (existing)
//   touch 2 (18-23h) window_close_nudge — still quiet, last free-form chance
//   day 2-14         manual_chase       — dashboard queue; operator sends
//                                         from the WhatsApp app (the API
//                                         can't free-form outside 24h)
//
// Hard caps: max 2 automated touches per conversation, ≥10h apart, never
// after a reply/order/opt-out/escalation, quiet-hours aware. The ledger
// lives in the sol_followups table (NOT text markers) — every automated
// send inserts a row there, and every cron consults it before sending.
// ════════════════════════════════════════════════════════════════════════════

export type FollowupKind =
  | 'quote_nudge'
  | 'window_close_nudge'
  | 'paylink_nudge'
  | 'manual_chase';

/** An assistant message containing a storefront product link = a quote. Same
 * definition send-followups has always used. */
export const PRODUCT_QUOTE_RE = /https?:\/\/(?:www\.)?oiikon\.com\/product\//i;

/**
 * Is this message of Sol's a quote worth following up, and for which store?
 * (owner 2026-12-20: Tienda Cuba quotes got no follow-up because only U.S.
 * product links counted.)
 *  - U.S. store: a storefront product link, as always.
 *  - Tienda Cuba: a Tienda Cuba link, or — in a chat that came from a Cuba ad
 *    (`cubaChat`) — a price, because there Sol gives the price first and the
 *    link only once the municipality is known.
 * A U.S. product link always means the U.S. store, also in a Cuba-ad chat.
 */
export function quoteMarket(content: string, opts: { cubaChat?: boolean } = {}): BuyMarket | null {
  if (CUBA_LINK_RE.test(content)) return 'cuba';
  if (PRODUCT_QUOTE_RE.test(content)) return 'usa';
  if (opts.cubaChat && /\$\s?\d/.test(content)) return 'cuba';
  return null;
}

/**
 * Owner 2026-12-20: when a person already wrote to the customer after their
 * last message (from the dashboard or the operator's WhatsApp), Sol must not
 * add an automated follow-up on top of it the same day.
 *
 * Sol answers within seconds of an inbound message, so an assistant message
 * sent more than MANUAL_GAP_MINUTES after the customer's last message is
 * either a person's message or one of our own automated nudges. The nudges
 * are in the sol_followups ledger (`nudgeTimes`); anything else is a person.
 */
export const MANUAL_GAP_MINUTES = 30;
export function personWroteAfterLastInbound(
  msgs: Array<{ role: string; created_at: string }>,
  lastInboundAt: string,
  nudgeTimes: string[] = []
): boolean {
  const from = Date.parse(lastInboundAt) + MANUAL_GAP_MINUTES * 60 * 1000;
  const nudges = nudgeTimes.map((t) => Date.parse(t));
  return msgs.some((m) => {
    if (m.role !== 'assistant') return false;
    const t = Date.parse(m.created_at);
    if (!(t > from)) return false;
    return !nudges.some((n) => Math.abs(n - t) <= 5 * 60 * 1000);
  });
}

/** Max automated nudges per conversation, across all kinds. */
export const MAX_AUTO_NUDGES = 2;
/** Minimum spacing between two automated nudges. */
export const MIN_NUDGE_GAP_HOURS = 10;

export interface QuoteNudgeInput {
  customerName: string | null;
  lastAssistantContent: string;
  language: NudgeLanguage;
  /** Rotates the copy so consecutive leads don't read identical. Any int. */
  variant?: number;
  /** 'cuba' = Tienda Cuba wording (card on the Cuba store, no "link de pago"). */
  market?: BuyMarket;
}

/**
 * Touch-1 for a quoted-but-quiet lead (same evening, 2-6h). Asks for the
 * close softly: answer doubts + offer to leave the order ready. Makes NO
 * price/discount/stock claims — those may have changed since the quote.
 */
export function buildQuoteNudgeDraft(input: QuoteNudgeInput): string {
  const { customerName, lastAssistantContent, language } = input;
  const model = extractProductModel(lastAssistantContent);
  const first = formatFirstName(customerName);
  const v = Math.abs(input.variant ?? 0) % 2;

  // Tienda Cuba (owner 2026-12-20): Cuba quotes used to get no follow-up at
  // all. Spanish unless the customer writes in English; no price, no model
  // guess, no PayPal/Affirm/"link de pago" (those are the U.S. store's).
  if (input.market === 'cuba') {
    return language === 'en'
      ? `${first ? `Hi ${first}, ` : 'Hi, '}just circling back on what we looked at for Cuba. Any questions I can clear up? I'm here whenever you're ready — no pressure. 😊`
      : `${first ? `Hola ${first}, ` : 'Hola, '}quedé pendiente con lo que vimos para Cuba. ¿Le quedó alguna duda que le pueda aclarar? Aquí estoy cuando guste, sin compromiso. 😊`;
  }

  if (language === 'en') {
    const g = first ? `Hi ${first}, ` : 'Hi, ';
    const what = model ? `the ${model}` : 'the unit I recommended';
    return v === 0
      ? `${g}what did you think of ${what}? Happy to answer any question right away — and if you're ready, I'll set up your secure checkout link so it's done in 2 minutes. 😊`
      : `${g}just circling back on ${what}. Any questions I can clear up? Whenever you're ready I'll get your order link set — no pressure. 😊`;
  }
  if (language === 'fr') {
    const g = first ? `Bonjour ${first}, ` : 'Bonjour, ';
    const what = model ? `le ${model}` : `l'équipement que je vous ai recommandé`;
    return `${g}que pensez-vous de ${what} ? Je réponds à toute question tout de suite — et si vous êtes prêt(e), je vous prépare le lien de paiement sécurisé en 2 minutes. 😊`;
  }
  if (language === 'ht') {
    const g = first ? `Bonjou ${first}, ` : 'Bonjou, ';
    const what = model ? `${model} la` : 'aparèy mwen te rekòmande a';
    return `${g}kisa ou panse de ${what}? M ap reponn nenpòt kesyon touswit — epi si ou pare, m ap prepare lyen peman sekirize ou a nan 2 minit. 😊`;
  }
  const g = first ? `Hola ${first}, ` : 'Hola, ';
  const what = model ? `el ${model}` : 'el equipo que le recomendé';
  return v === 0
    ? `${g}¿qué le pareció ${what}? Cualquier duda se la respondo al momento — y si ya se decidió, le preparo su link de pago seguro y queda listo en 2 minutos. 😊`
    : `${g}quedé pendiente con ${what}. ¿Le quedó alguna duda que le pueda aclarar? Cuando me diga, se lo dejo listo para ordenar — sin compromiso. 😊`;
}

/**
 * Suggested copy for the MANUAL chase queue (>24h — operator sends it from
 * the WhatsApp app, where a human 1-to-1 message is allowed). No price or
 * discount claims (they may have changed); just reopen + offer help.
 */
export function buildManualChaseDraft(input: {
  customerName: string | null;
  sku: string | null;
  language: 'es' | 'en';
}): string {
  const first = formatFirstName(input.customerName);
  if (input.language === 'en') {
    const g = first ? `Hi ${first}! ` : 'Hi! ';
    const what = input.sku ? `the *${input.sku}*` : 'the power station you were looking at';
    return `${g}It's Sol from Oiikon 😊 A few days ago we talked about ${what} — it's still available. If any question was holding you back, I'll answer it right away, and whenever you're ready I can leave your order set up in 2 minutes. Still interested?`;
  }
  const g = first ? `¡Hola ${first}! ` : '¡Hola! ';
  const what = input.sku ? `el *${input.sku}*` : 'el equipo que estuvo mirando';
  return `${g}Soy Sol de Oiikon 😊 Hace unos días hablamos de ${what} — sigue disponible. Si alguna duda lo detuvo, se la respondo al momento, y cuando guste se lo dejo listo para ordenar en 2 minutos. ¿Le interesa todavía?`;
}
