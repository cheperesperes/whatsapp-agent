// ============================================================
// Website chat agent — POST /api/chat
// ============================================================
// Browser widget hits this endpoint with { sessionId, message }.
// Reuses Sol's brain (generateSolResponse + catalog + KB + profile)
// and stores the conversation in Supabase tagged channel='web'.
//
// Why this exists: Meta's WhatsApp Cloud API silently drops outbound
// messages to Cuban WhatsApp accounts (sanctions filter). The website
// widget bypasses Meta entirely — Cuban visitors who reach oiikon.com
// can chat with Sol directly, no phone number required.

import { isStoreClosed, storeClosedReply, wasToldClosed, STORE_CLOSED_REASON } from '@/lib/store-closed';
import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { getLearnedBehaviorsBlock } from '@/lib/learning';
import { replaceProofVideoTags } from '@/lib/proof-videos';

export const dynamic = 'force-dynamic';

// Give the function 30s so a cold-start + slow LLM round-trip can still
// complete before Vercel kills it. Without this, the platform's default
// (~15s on Pro) was aborting the first request after the function had
// been idle and customers saw the widget's "Couldn't send your message"
// fallback. Combined with the client-side retry in public/widget.js,
// the cold-start failure becomes invisible to users.
export const maxDuration = 30;

import { validateSolReply } from '@/lib/validate-reply';
import { ensureFirstReplyDisclosure } from '@/lib/ai-disclosure';
import { extractRestockTags, recordRestockInterest } from '@/lib/restock';
import {
  getOrCreateWebConversation,
  loadRecentMessages,
  storeMessage,
  loadAgentCatalog,
  restockableSkus,
  usProductsFor,
  formatProductCatalogForPrompt,
  loadActiveOffers,
  loadProductCosts,
  formatOffersForPrompt,
  loadKnowledgeBase,
  formatKnowledgeBaseForPrompt,
  loadCustomerProfile,
  upsertCustomerProfile,
  formatCustomerProfileForPrompt,
  createKBSuggestion,
  getProductImages,
  upsertLeadScore,
  countRecentUserMessagesFromPhone,
} from '@/lib/supabase';
import { getSolPhotos, realPhotosFor } from '@/lib/sol-photos';
import {
  generateSolResponse,
  extractCustomerFacts,
  extractKBSuggestions,
  scoreLeadQuality,
  buildDynamicDirectives,
  deriveKnownProductHint,
  mergeReading,
} from '@/lib/anthropic';
import { classifyIntent, formatIntentHintForPrompt } from '@/lib/classifier';
import {
  loadCompetitorModels,
  formatCompetitorsForPrompt,
  loadCompetitorStats,
  formatCompetitorStatsForPrompt,
} from '@/lib/competitors';
import { extractAndPersist as extractCompetitorMention } from '@/lib/competitor-extractor';
import { resolveLanguage } from '@/lib/language';
import { buildFirstContactDirective } from '@/lib/ad-landing';
import { lookupOrderForCustomer, formatOrderForPrompt } from '@/lib/order-lookup';
import { escalateConversation } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/whatsapp';
import { emailOperatorAlert } from '@/lib/operator-alert';
import type { CustomerProfile, Message } from '@/lib/types';
import {
  isCubaContext,
  loadCubaStoreFacts,
  formatCubaStoreBlock,
  oneStorePerReply,
  wantsUsDelivery,
  US_DELIVERY_DIRECTIVE,
  stripWhatsAppForCuba,
  cubaSellableSkus,
  enforceCubaBusinessRule,
  stripInCubaStockClaims,
  CUBA_FAQ_URL,
  type CubaStoreFacts,
} from '@/lib/cuba-store';

// Per-session abuse cap (rolling hour). Mirrors HOURLY_MESSAGE_CAP in webhook.
const HOURLY_MESSAGE_CAP = Number(process.env.HOURLY_MESSAGE_CAP ?? 40);

// Operator line for handoff alerts (same default as the WhatsApp webhook).
const OPERATOR_PHONE = process.env.OPERATOR_PHONE ?? '+15617024893';

async function sendWebHandoffAlert(
  operatorPhone: string,
  info: { sessionId: string; displayName: string | null; reason: string; lastCustomerMessage: string; conversationId: string }
): Promise<void> {
  const alert = [
    '🚨 HANDOFF (chat web oiikon.com)',
    `Cliente: ${info.displayName ?? 'sin nombre'} · sesión ${info.sessionId.slice(0, 8)}`,
    `Razón: ${info.reason}`,
    `Último mensaje: "${info.lastCustomerMessage}"`,
    '',
    'Se le pidió continuar por WhatsApp (+1 561 698 8477); si escribe, el hilo llega aquí. Conversación en el panel: ' + info.conversationId,
  ].join('\n');
  // Email backup first (never throws): the WhatsApp alert is rejected by Meta
  // when the operator is outside the 24h window (131047).
  await emailOperatorAlert(`Sol: cliente de la web esperando (${info.displayName ?? 'sin nombre'})`, alert.split('\n'));
  await sendWhatsAppMessage(operatorPhone, alert);
}

// `[SEND_IMAGE:SKU]` extraction — same regex as the webhook.
const IMAGE_TAG_REGEX = /\[SEND_IMAGE:\s*([A-Z0-9][A-Z0-9_\-./]*)\s*\]/gi;
const MAX_IMAGES_PER_REPLY = 3;

interface ChatRequest {
  sessionId: string;
  message: string;
  displayName?: string | null;
  browserLang?: string | null; // visitor's browser/page language tag, e.g. "pt-BR"
  // Page the widget is on. Only 'cuba' is recognized: the Tienda Cuba pages
  // (oiikon.com/cuba…) — the visitor may ask "¿cuánto tarda?" without naming Cuba.
  pageContext?: string | null;
}

interface ChatImage {
  sku: string;
  url: string;
}

interface ChatResponse {
  reply: string;
  images: ChatImage[];
  handoff: string | null;
  // True when Sol emitted [LEAD_CARD]: the widget shows the email opt-in card.
  showLeadCard?: boolean;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: ChatRequest;
  try {
    body = (await request.json()) as ChatRequest;
  } catch {
    return jsonWithCors(request, { error: 'invalid_json' }, { status: 400 });
  }

  const sessionId = body.sessionId?.trim();
  const message = body.message?.trim();
  const browserLang = typeof body.browserLang === 'string' ? body.browserLang : null;

  if (!sessionId || !/^[a-zA-Z0-9_-]{8,64}$/.test(sessionId)) {
    return jsonWithCors(request, { error: 'invalid_session_id' }, { status: 400 });
  }
  if (!message) {
    return jsonWithCors(request, { error: 'empty_message' }, { status: 400 });
  }
  if (message.length > 2000) {
    return jsonWithCors(request, { error: 'message_too_long' }, { status: 400 });
  }

  // Synthetic identifier for rate-limit lookups (the rate-limit query is
  // keyed on phone_number; web sessions store their identifier as
  // `web::sessionId` for that lookup only).
  const syntheticPhone = `web::${sessionId}`;

  const conversation = await getOrCreateWebConversation(sessionId, body.displayName ?? undefined);

  // Per-session rolling-hour cap to match the WhatsApp webhook's behavior.
  const recentCount = await countRecentUserMessagesFromPhone(syntheticPhone, 60);
  if (recentCount >= HOURLY_MESSAGE_CAP) {
    return jsonWithCors(request, {
      reply: 'Has alcanzado el límite de mensajes por hora. Un especialista te contactará pronto si es urgente.',
      images: [],
      handoff: 'rate_cap_exceeded',
    });
  }

  // Persist the user message synchronously so the conversation is durable
  // even if downstream AI fails.
  try {
    await storeMessage(conversation.id, 'user', message, false);
  } catch (err) {
    console.error('[chat] storeMessage user FAILED:', err);
    return jsonWithCors(request, { error: 'persist_failed' }, { status: 500 });
  }

  // ── Store closed (owner 2026-12-24): fixed answer, no AI, no selling ──
  if (await isStoreClosed()) {
    const history = await loadRecentMessages(conversation.id, 20);
    const lang = resolveLanguage(
      history.filter((m) => m.role === 'user').slice(-5).map((m) => m.content),
      undefined,
      browserLang,
    ).code;
    const closed = storeClosedReply({ text: message, lang, toldBefore: wasToldClosed(history), channel: 'web' });
    await storeMessage(conversation.id, 'assistant', closed.reply, closed.existingOrder);
    if (closed.existingOrder && !conversation.escalated) {
      waitUntil(
        (async () => {
          await escalateConversation(conversation.id, STORE_CLOSED_REASON, message);
          await sendWebHandoffAlert(OPERATOR_PHONE, {
            sessionId,
            displayName: body.displayName ?? null,
            reason: 'Tienda cerrada: cliente con un pedido ya hecho',
            lastCustomerMessage: message,
            conversationId: conversation.id,
          });
        })().catch((err) => console.error('[chat] store-closed alert failed:', err)),
      );
    }
    return jsonWithCors(request, {
      reply: closed.reply,
      images: [],
      handoff: closed.existingOrder ? STORE_CLOSED_REASON : null,
    });
  }

  try {
    const [history, products, knowledgeEntries, customerProfile, competitors, competitorStats, activeOffers, productCosts] = await Promise.all([
      loadRecentMessages(conversation.id, 20),
      loadAgentCatalog(),
      loadKnowledgeBase(),
      loadCustomerProfile(syntheticPhone),
      loadCompetitorModels(),
      loadCompetitorStats(),
      loadActiveOffers(),
      loadProductCosts(),
    ]);

    // Fire-and-forget competitor extraction
    const recentUserMessages = history
      .filter((m) => m.role === 'user')
      .slice(-3, -1)
      .map((m) => m.content);
    waitUntil(extractCompetitorMention(
      message,
      products.map((p) => ({ sku: p.sku, name: p.name })),
      recentUserMessages,
    ));

    const historyWithoutLast = history.slice(0, -1);

    const catalog = formatProductCatalogForPrompt(products) + formatOffersForPrompt(products, activeOffers, productCosts);
    const kbPrompt = formatKnowledgeBaseForPrompt(knowledgeEntries);
    const profilePrompt = formatCustomerProfileForPrompt(customerProfile);
    const competitorPrompt =
      formatCompetitorsForPrompt(competitors, products) +
      formatCompetitorStatsForPrompt(competitorStats);

    const intent = await classifyIntent(historyWithoutLast, message);
    const intentHint = formatIntentHintForPrompt(intent, {
      returning: historyWithoutLast.some((m) => m.role === 'assistant'),
    });

    const recentUserMsgs = [
      ...historyWithoutLast.filter((m) => m.role === 'user').slice(-4).map((m) => m.content),
      message,
    ];
    // es/en/fr/ht come from the message heuristic; any OTHER language the
    // visitor's browser declares (Portuguese, etc.) is honored when the message
    // itself is ambiguous, so Sol replies in the customer's real language.
    const resolvedLang = resolveLanguage(recentUserMsgs, customerProfile?.language, browserLang);
    const detectedLang = resolvedLang.code;
    const languageLock = resolvedLang.lock;

    if (customerProfile?.language !== detectedLang) {
      waitUntil(
        upsertCustomerProfile(syntheticPhone, { language: detectedLang }).catch((err) =>
          console.warn(`[chat] language persist failed for ${syntheticPhone}:`, err)
        )
      );
    }

    let firstContactDirective = '';
    if (historyWithoutLast.length === 0) {
      const built = buildFirstContactDirective(message, detectedLang);
      if (built) firstContactDirective = built.directive;
    }

    const userTurnCount = historyWithoutLast.filter((m) => m.role === 'user').length + 1;
    const dynamicDirectives = buildDynamicDirectives({
      userTurnCount,
      intentStage: customerProfile?.reading?.intent_stage ?? undefined,
      lastUserText: message,
      // Web has no ad referral, but the last-quoted product still anchors a
      // bare "¿precio?" to that unit instead of a generic catalog.
      knownProductHint: deriveKnownProductHint({ history: historyWithoutLast }),
    });

    // Order status: if the visitor typed an order number, load + verify it so
    // Sol answers "¿dónde está mi pedido?" herself instead of escalating.
    // Fails soft — a lookup error just means no order block this turn.
    let orderBlock = '';
    let orderVerified = false;
    try {
      const orderView = await lookupOrderForCustomer({ recentUserTexts: recentUserMsgs, channel: 'web' });
      orderBlock = formatOrderForPrompt(orderView);
      orderVerified = !!orderView?.verified;
    } catch (err) {
      console.warn('[chat] order lookup failed:', err);
    }

    // ── Tienda Cuba (website chat only — owner decision 2026-12-11) ──
    // If the visitor talked about Cuba, give Sol the Tienda Cuba facts so it
    // answers for a buyer outside Cuba and sends them to oiikon.com/cuba.
    // WhatsApp never gets this (see app/api/webhook — it doesn't pass it).
    const onCubaPage = body.pageContext === 'cuba';
    const cubaContext =
      onCubaPage ||
      isCubaContext(
        [...historyWithoutLast.filter((m) => m.role === 'user').map((m) => m.content), message],
        historyWithoutLast.filter((m) => m.role === 'assistant').map((m) => m.content)
      );
    let cubaFacts: CubaStoreFacts | null = null;
    if (cubaContext) cubaFacts = await loadCubaStoreFacts();
    // On a Tienda Cuba page, never fall back to the USA-only answer: if the
    // store facts can't be loaded, point to the questions page and email.
    if (onCubaPage && !cubaFacts) {
      const unavailable =
        detectedLang === 'en'
          ? `I can't load the Tienda Cuba details right now 🙏 You'll find the answers here: ${CUBA_FAQ_URL} — or write to info@oiikon.com.`
          : `Ahora mismo no puedo cargar los datos de la Tienda Cuba 🙏 Aquí tiene las respuestas: ${CUBA_FAQ_URL} — o escríbanos a info@oiikon.com.`;
      console.warn(`[chat][cuba] conv=${conversation.id} Cuba page but store facts unavailable — fixed reply`);
      await storeMessage(conversation.id, 'assistant', unavailable, false);
      return jsonWithCors(request, { reply: unavailable, images: [], handoff: null });
    }
    const usDelivery = wantsUsDelivery(history);
    const cubaStoreBlock = cubaFacts
      ? formatCubaStoreBlock(cubaFacts, { onCubaPage }) + (usDelivery ? US_DELIVERY_DIRECTIVE : '')
      : '';
    const cubaActive = cubaStoreBlock.length > 0;
    // Owner-approved lessons for this kind of chat (cached 10 min; fails soft).
    const learnedBehaviors = await getLearnedBehaviorsBlock(cubaActive ? 'cuba' : 'usa');

    // On a Tienda Cuba page the visitor often doesn't say "Cuba" ("¿cómo
    // pago?"). Tell the model where they are in the turn itself — the most
    // reliable place — without changing what is stored as their message.
    const modelMessage = onCubaPage && !usDelivery
      ? `[Contexto: el visitante escribe desde una página de la Tienda Cuba (oiikon.com/cuba).]\n${message}`
      : message;

    const { message: aiMessage, handoffReason: rawHandoffReason, metrics: solMetrics } = await generateSolResponse(
      historyWithoutLast,
      modelMessage,
      catalog,
      kbPrompt,
      profilePrompt,
      intentHint,
      competitorPrompt,
      languageLock,
      firstContactDirective,
      dynamicDirectives + orderBlock,
      'web', // channelHint
      learnedBehaviors,
      cubaStoreBlock
    );

    // Extract `[SEND_IMAGE:SKU]` tags into a structured image list the
    // frontend renders inline (instead of sending separate WhatsApp media).
    const { text: extractedText, skus } = extractImageTags(aiMessage);
    let rawCleanText = replaceProofVideoTags(extractedText);

    // `[RESTOCK_ALERT: SKU]` — the customer accepted "le avisamos cuando
    // regrese". Strip the tag and record the interest; the inventory-sync
    // cron alerts the operator when the product comes back.
    const restock = extractRestockTags(rawCleanText);
    rawCleanText = restock.text;
    if (restock.skus.length > 0) {
      waitUntil(
        recordRestockInterest({
          skus: restock.skus,
          channel: 'web',
          conversationId: conversation.id,
          contact: syntheticPhone,
          validSkus: restockableSkus(products),
        }).then((n) => {
          if (n > 0) console.log(`[chat] restock interest recorded conv=${conversation.id}: ${restock.skus.join(',')}`);
        }).catch((err) => console.warn('[chat] restock interest failed:', err))
      );
    }

    // `[LEAD_CARD]` — Sol asks the widget to show the email opt-in card now
    // (buying interest without a product link, visitor about to leave, etc.).
    // The widget still enforces its own once-per-device guard.
    let showLeadCard = false;
    rawCleanText = rawCleanText
      .replace(/\[LEAD_CARD\]/gi, () => { showLeadCard = true; return ''; })
      .replace(/[ \t]+\n/g, '\n')
      .trim();

    // Tienda Cuba guards (only when the Cuba block was given): no U.S. Stripe
    // store link, no WhatsApp/phone except in a hand-off reply, and no sale to
    // a business or for resale (owner: "do not sell to tcp or mypime") in a
    // Cuba conversation. A hand-off is allowed since 2026-12-17 (owner) and is
    // cancelled when the request is a business/resale decline.
    let handoffReason = rawHandoffReason;
    if (cubaActive) {
      const links = oneStorePerReply(rawCleanText, cubaFacts, usProductsFor(products), usDelivery, detectedLang === 'en' ? 'en' : 'es');
      if (links.action !== 'none') console.warn(`[chat][cuba] conv=${conversation.id} one store per reply: ${links.action}`);
      // Owner 2026-12-17: a Tienda Cuba hand-off on the website alerts the
      // operator and gives the customer (561) 698-8477 on WhatsApp. Only the
      // hand-off reply may carry it; any other WhatsApp/phone mention is cut.
      if (handoffReason) {
        rawCleanText = links.text;
      } else {
        const wa = stripWhatsAppForCuba(links.text, detectedLang === 'en' ? 'en' : 'es');
        if (wa.removed) console.warn(`[chat][cuba] conv=${conversation.id} removed WhatsApp/phone mention`);
        rawCleanText = wa.text;
      }
      const stock = stripInCubaStockClaims(rawCleanText);
      if (stock.removed) console.warn(`[chat][cuba] conv=${conversation.id} removed "ya está en Cuba" phrasing`);
      rawCleanText = stock.text;
      if (!rawCleanText.trim()) {
        rawCleanText =
          detectedLang === 'en'
            ? `You'll find everything about ordering for family in Cuba here: ${CUBA_FAQ_URL} 🙏 What else can I help you with?`
            : `Aquí tiene todo sobre cómo comprar para su familia en Cuba: ${CUBA_FAQ_URL} 🙏 ¿En qué más le ayudo?`;
      }
      const biz = enforceCubaBusinessRule(
        [...historyWithoutLast.filter((m) => m.role === 'user').map((m) => m.content), message],
        rawCleanText,
        detectedLang === 'en' ? 'en' : 'es'
      );
      if (biz.enforced) console.warn(`[chat][cuba] conv=${conversation.id} business/resale request — fixed decline sent`);
      rawCleanText = biz.text;
      // A business/resale request is declined, never passed to a person.
      if (biz.enforced && handoffReason) {
        console.warn(`[chat][cuba] conv=${conversation.id} hand-off cancelled (business/resale decline): ${handoffReason}`);
        handoffReason = null;
      }
      console.log(`[chat][cuba] conv=${conversation.id} cuba block used; metrics=${(solMetrics ?? []).join(',')}`);
    }

    // Pre-send validation gate (lib/validate-reply.ts). The web widget has
    // no pay-link builder, so ANY checkout URL here is model-invented.
    const validated = validateSolReply(rawCleanText, products, {
      forbidAllPaymentUrls: true,
      orderContext: orderVerified,
      language: detectedLang === 'en' || detectedLang === 'fr' || detectedLang === 'ht' ? detectedLang : 'es',
      allowSkus: cubaActive ? cubaSellableSkus(cubaFacts) : undefined,
    });
    if (validated.violations.length > 0) {
      console.warn(
        `[VALIDATOR][chat] conv=${conversation.id} :: ${validated.violations.map((v) => `${v.rule}(${v.detail})`).join(' ; ')}`
      );
    }
    // AI disclosure on the first reply (owner 2026-12-17).
    const disclosed = ensureFirstReplyDisclosure(
      validated.text,
      !historyWithoutLast.some((m) => m.role === 'assistant'),
      detectedLang
    );
    if (disclosed.added) console.log(`[chat] conv=${conversation.id} added AI disclosure to first reply`);
    const cleanText = disclosed.text;
    const blockedSkuSet = new Set(validated.blockedSkus.map((s) => s.toUpperCase()));
    const images = await resolveImages(skus.filter((s) => !blockedSkuSet.has(s.toUpperCase())));

    await storeMessage(conversation.id, 'assistant', cleanText, !!handoffReason);

    // ── Handoff on the web channel ──
    // Nobody can answer inside the browser widget (the dashboard has no push
    // path to it), so a web handoff used to be a dead end: Sol said "le
    // conecto con el especialista" and nothing happened. Now it (a) marks the
    // conversation escalated so it shows in the dashboard, (b) alerts the
    // operator on WhatsApp, and (c) the widget shows a "continue on WhatsApp"
    // button (see public/widget.js) so the customer lands where a human can
    // actually take over the thread.
    if (handoffReason && !conversation.escalated) {
      try {
        await escalateConversation(conversation.id, handoffReason, message);
      } catch (err) {
        console.error(`[chat] escalateConversation failed for ${conversation.id}:`, err);
      }
      waitUntil(
        sendWebHandoffAlert(OPERATOR_PHONE, {
          sessionId,
          displayName: body.displayName ?? customerProfile?.display_name ?? null,
          reason: handoffReason,
          lastCustomerMessage: message,
          conversationId: conversation.id,
        }).catch((err) => console.error('[chat] web handoff alert failed:', err))
      );
    }

    waitUntil(
      runBackgroundLearning(conversation.id, syntheticPhone, cubaActive, [
        ...history,
        { id: '', conversation_id: conversation.id, role: 'assistant', content: cleanText, handoff_detected: !!handoffReason, created_at: new Date().toISOString() },
      ], customerProfile).catch((err) => console.warn('[chat][learning] failed:', err))
    );

    return jsonWithCors(request, {
      reply: cleanText,
      images,
      handoff: handoffReason,
      showLeadCard,
    });
  } catch (err) {
    console.error('[chat] AI error:', err);
    const fallback = 'Lo siento, tuve un problema técnico. Por favor intenta de nuevo en un momento.';
    try {
      await storeMessage(conversation.id, 'assistant', fallback, false);
    } catch {
      /* ignore */
    }
    return jsonWithCors(request, { reply: fallback, images: [], handoff: null });
  }
}

// CORS preflight — the widget will be embedded on oiikon.com (different
// origin from whatsapp-agent-ebon-nine.vercel.app) and browsers will send
// an OPTIONS preflight before POST. Allow oiikon.com explicitly.
export async function OPTIONS(request: NextRequest): Promise<NextResponse> {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(request),
  });
}

function jsonWithCors(
  request: NextRequest,
  data: unknown,
  init?: { status?: number }
): NextResponse {
  return NextResponse.json(data as Record<string, unknown>, {
    status: init?.status ?? 200,
    headers: corsHeaders(request),
  });
}

function corsHeaders(request: NextRequest): Record<string, string> {
  const origin = request.headers.get('origin') ?? '';
  const exactAllowed = new Set([
    'https://whatsapp-agent-ebon-nine.vercel.app',
  ]);
  // Allow oiikon.com and any subdomain (m.oiikon.com, staging.oiikon.com,
  // Hostinger preview hosts, etc.) over HTTPS. Customers reaching the
  // chat widget from a non-canonical host were getting CORS-blocked and
  // seeing "No pude enviar tu mensaje" without any request hitting us.
  const isOiikonHost = /^https:\/\/([a-z0-9-]+\.)*oiikon\.com$/i.test(origin);
  const isAllowed = exactAllowed.has(origin) || isOiikonHost;
  return {
    'Access-Control-Allow-Origin': isAllowed ? origin : 'https://oiikon.com',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function extractImageTags(message: string): { text: string; skus: string[] } {
  const seen = new Set<string>();
  const skus: string[] = [];
  for (const match of message.matchAll(IMAGE_TAG_REGEX)) {
    const sku = match[1].toUpperCase();
    if (!seen.has(sku)) {
      seen.add(sku);
      skus.push(sku);
      if (skus.length >= MAX_IMAGES_PER_REPLY) break;
    }
  }
  const text = message.replace(IMAGE_TAG_REGEX, '').replace(/[ \t]+\n/g, '\n').trim();
  return { text, skus };
}

async function resolveImages(skus: string[]): Promise<ChatImage[]> {
  const out: ChatImage[] = [];
  for (const sku of skus) {
    try {
      // One catalog image per product; all the real photos when we have them (lib/sol-photos).
      const urls = await getSolPhotos(sku, Math.max(1, realPhotosFor(sku, MAX_IMAGES_PER_REPLY).length));
      for (const url of urls) out.push({ sku, url });
    } catch (err) {
      console.warn(`[chat] resolveImages failed for ${sku}:`, err);
    }
  }
  return out;
}

async function runBackgroundLearning(
  conversationId: string,
  identifier: string,
  // Tienda Cuba chat: skip KB suggestions — the knowledge base is shared with
  // WhatsApp, which must stay USA-only.
  cubaChat: boolean,
  history: Message[],
  existingProfile: CustomerProfile | null
) {
  if (history.length < 2) return;

  const [facts, suggestions, leadScore] = await Promise.all([
    extractCustomerFacts(history, existingProfile),
    cubaChat ? Promise.resolve([]) : extractKBSuggestions(history),
    scoreLeadQuality(history),
  ]);

  if (facts) {
    // Re-read + re-merge at write time so a concurrent reading write isn't
    // clobbered by this stale-snapshot object — same race-proofing as the
    // webhook's learning path (null-preserves-existing keeps seeded fields).
    const latest = facts.reading ? await loadCustomerProfile(identifier) : existingProfile;
    const reading = facts.reading
      ? mergeReading(latest?.reading ?? null, facts.reading, new Date().toISOString())
      : null;
    await upsertCustomerProfile(identifier, {
      display_name: facts.display_name ?? null,
      summary: facts.summary ?? null,
      facts: facts.facts ?? [],
      reading,
    });
  }

  for (const s of suggestions) {
    await createKBSuggestion({
      question: s.question,
      answer: s.answer,
      category: s.category,
      conversation_id: conversationId,
      rationale: s.rationale,
    });
  }

  if (leadScore) {
    await upsertLeadScore(conversationId, leadScore);
  }
}

// ─────────────────────────────────────────────────────────────
// Keep-warm ping. The Vercel cron (vercel.json → /api/chat, every 5 min)
// GETs this so the serverless instance never goes cold. Without it, a
// low-traffic stretch lets the instance sleep, and the next real visitor
// eats a ~10s cold-start that the chat widget surfaces as "Couldn't send
// your message." Intentionally does NO work (no DB, no LLM) — just
// touching the route keeps its loaded module + warm instance alive.
export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ ok: true, warm: true });
}
