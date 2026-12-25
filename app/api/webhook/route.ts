import { isStoreClosed, storeClosedReply, wasToldClosed, STORE_CLOSED_REASON } from '@/lib/store-closed';
import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { getLearnedBehaviorsBlock } from '@/lib/learning';
import { replaceProofVideoTags } from '@/lib/proof-videos';
import { extractRestockTags, recordRestockInterest } from '@/lib/restock';

// Always process webhook requests dynamically — never cache
export const dynamic = 'force-dynamic';
import {
  getOrCreateConversation,
  loadRecentMessages,
  storeMessage,
  escalateConversation,
  deescalateConversation,
  getConversationByPhone,
  loadAgentCatalog,
  restockableSkus,
  usProductsFor,
  formatProductCatalogForPrompt,
  loadActiveOffers,
  loadProductCosts,
  formatOffersForPrompt,
  getDashboardStats,
  loadKnowledgeBase,
  formatKnowledgeBaseForPrompt,
  addKnowledgeEntry,
  hasProcessedMessageSid,
  storeInboundMessageGate,
  countRecentUserMessagesFromPhone,
  optOutConversation,
  loadCustomerProfile,
  upsertCustomerProfile,
  formatCustomerProfileForPrompt,
  createKBSuggestion,
  getProductImages,
  getRecentDispatchedSkus,
  recordDispatchedSkus,
  upsertLeadScore,
  markConversationWon,
  getConversationByAnyPhone,
  resolveProductFromUrl,
  resolveAdProductFromUrlHistory,
  resolveAdProductFromMap,
  updateConversationFields,
  OPERATOR_REPLY_REASON,
} from '@/lib/supabase';
import { getSolPhotos, realPhotosFor } from '@/lib/sol-photos';
import {
  generateSolResponse,
  extractCustomerFacts,
  extractKBSuggestions,
  scoreLeadQuality,
  mergeReading,
  buildDynamicDirectives,
  deriveKnownProductHint,
} from '@/lib/anthropic';
import { classifyIntent, formatIntentHintForPrompt } from '@/lib/classifier';
import {
  loadCompetitorModels,
  formatCompetitorsForPrompt,
  loadCompetitorStats,
  formatCompetitorStatsForPrompt,
} from '@/lib/competitors';
import { extractAndPersist as extractCompetitorMention } from '@/lib/competitor-extractor';
import { normalizeWhatsAppFormatting } from '@/lib/whatsapp-format';
import { applyPayLinkMarkers, applyPriceMatchMarkers } from '@/lib/paylink';
import { validateSolReply, extractCheckoutUrls } from '@/lib/validate-reply';
import { ensureFirstReplyDisclosure } from '@/lib/ai-disclosure';
import {
  detectLanguageFromHistory,
  formatLanguageLockForPrompt,
} from '@/lib/language';
import { buildFirstContactDirective } from '@/lib/ad-landing';
import { lookupOrderForCustomer, formatOrderForPrompt } from '@/lib/order-lookup';
import { timezoneFromPhone } from '@/lib/timezone';
import {
  sendWhatsAppMessage,
  sendHandoffAlert,
  sendEscalatedMessageAlert,
  parseIncomingMessage,
  parseOwnerCommand,
  sendReplyForParsed,
  sendImageForParsed,
  type ParsedIncomingMessage,
} from '@/lib/whatsapp';
import { verifyMetaSignature } from '@/lib/whatsapp-meta';
import { isOperatorWindowFailure, sendOperatorTemplatePing, SOL_DASHBOARD_URL } from '@/lib/operator-alert';
import { sendTemplateForRejectedAlert } from '@/lib/operator-templates';
import {
  relayOperatorReply,
  relayConfirmation,
  findAlertCustomer,
  needsHandoffWaitNote,
  listWaitingCustomers,
  sendOperatorTextToCustomer,
  whichCustomerMessage,
} from '@/lib/operator-relay';
import {
  isCubaContext,
  isCubaAdSource,
  loadCubaAdRules,
  cubaAdClickReason,
  markCubaAdSource,
  formatCubaArrivalDirective,
  loadCubaStoreFacts,
  formatCubaStoreBlock,
  oneStorePerReply,
  wantsUsDelivery,
  US_DELIVERY_DIRECTIVE,
  cubaSellableSkus,
  enforceCubaBusinessRule,
  stripInCubaStockClaims,
  type CubaStoreFacts,
} from '@/lib/cuba-store';
import type { CustomerProfile, Message } from '@/lib/types';

// ── Rate limiting: per-phone debounce ──────────────────────
// In-memory Set of phones currently being processed. We hold the lock for
// the full lifetime of a single webhook invocation (try/finally below) so
// that a second message from the same customer arriving WHILE we're still
// calling Claude is debounced. The MAX_HOLD timer is only a safety net for
// the case where a try/finally block somehow fails to release (it should
// never trigger in practice — but a stuck lock would silently drop every
// future message from that customer until cold-start, which is worse than
// occasionally over-running).
const processingPhones = new Set<string>();
const RATE_LIMIT_MAX_HOLD_MS = 30_000;

// Rolling-hour hard cap per phone (abuse guard)
const HOURLY_MESSAGE_CAP = Number(process.env.HOURLY_MESSAGE_CAP ?? 40);

const OPERATOR_PHONE = process.env.OPERATOR_PHONE ?? '+15617024893';
// Owner 2026-12-18: no question at the end (customers often send voice notes).
const NON_TEXT_REPLY = 'Por ahora no puedo escuchar audios ni ver fotos. Escríbame su pregunta y le respondo.';
// Owner 2026-12-18: one short note when a customer writes during a hand-off
// before the owner has answered, so they aren't left in silence.
const HANDOFF_WAIT_NOTE = {
  es: 'Ya le pasé su caso a una persona del equipo; le responde aquí lo antes posible.',
  en: "I've passed your case to a person on our team; they'll reply here as soon as possible.",
};

// AI-failure operator heartbeat debounce. During a sustained Anthropic outage
// (credits lapsed, key revoked, 5xx storm) many leads fail at once. We escalate
// EVERY failed conversation (durable per-lead record in the dashboard queue),
// but only ping the operator's WhatsApp once per window so Ed isn't buried in
// dozens of identical alerts. Module state resets on cold start, so this is
// best-effort across lambda instances — acceptable for an alert dedup.
let lastAiFailureAlertAt = 0;
const AI_FAILURE_ALERT_WINDOW_MS = 5 * 60_000;

// Escape hatch for the Meta signature check — needed during initial onboarding
// before META_APP_SECRET is set. Production MUST NOT set this; once the App
// Secret is in Vercel, drop this flag. Hard guard: the bypass is IGNORED in
// production so a stray env var can never disable signature verification on the
// live webhook (defense against accidental/ malicious prod misconfig).
const IS_PRODUCTION = process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
const SKIP_META_SIG_VERIFY = process.env.SKIP_META_SIGNATURE === '1' && !IS_PRODUCTION;

// Opt-out keywords (case-insensitive, whole message or substring match).
// Tagged by language so we send the unsubscribe confirmation in the
// customer's actual language rather than guessing from the keyword's
// character set (Spanish "BAJA" / "CANCELAR" / "SALIR" are all-ASCII and
// were misclassified as English by a regex that just checked for accents).
// NOTE: 'para' was removed — it's an extremely common Spanish word ("for") and a
// one-word reply like "para" (as in "para [mi casa]") was silently unsubscribing
// real leads. Intentional Spanish opt-out is still covered by "darme de baja" /
// "no mas mensajes" in the CONTAINS list and by "baja" / "cancelar" here.
const OPT_OUT_KEYWORDS_EXACT_ES = new Set([
  'baja', 'cancelar', 'desuscribir', 'salir',
]);
const OPT_OUT_KEYWORDS_EXACT_EN = new Set([
  'stop', 'cancel', 'unsubscribe', 'quit', 'optout',
]);
const OPT_OUT_KEYWORDS_CONTAINS_ES = [
  'no mas mensajes', 'no más mensajes', 'no me escribas', 'no me escriban',
  'no quiero recibir mensajes', 'darme de baja',
];
const OPT_OUT_KEYWORDS_CONTAINS_EN = [
  'opt out', 'opt-out',
];

// ============================================================
// GET — Webhook Verification
// ============================================================
export async function GET(request: NextRequest) {
  console.log('[WEBHOOK GET] Verification request received');

  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  // Accept either env var — META_WHATSAPP_VERIFY_TOKEN is the canonical one
  // for the new Meta Cloud API path; WHATSAPP_VERIFY_TOKEN is the legacy
  // name kept for back-compat.
  const expectedToken =
    process.env.META_WHATSAPP_VERIFY_TOKEN ?? process.env.WHATSAPP_VERIFY_TOKEN;

  console.log('[WEBHOOK GET] mode:', mode, '| token match:', token === expectedToken);

  if (mode === 'subscribe' && token === expectedToken) {
    console.log('[WEBHOOK GET] Verification successful, returning challenge');
    return new NextResponse(challenge, { status: 200 });
  }

  console.log('[WEBHOOK GET] Verification failed — token mismatch');
  return new NextResponse('Forbidden', { status: 403 });
}

// ============================================================
// POST — Incoming Messages
// ============================================================
export async function POST(request: NextRequest) {
  console.log('[WEBHOOK POST] Incoming webhook payload received');

  // Meta sends JSON. We capture the raw text body so the signature
  // verifier can hash the exact byte-for-byte body Meta signed.
  let rawJson = '';
  let body: unknown = null;
  try {
    rawJson = await request.text();
    body = rawJson ? JSON.parse(rawJson) : null;
  } catch {
    console.warn('[WEBHOOK POST] Failed to parse JSON');
  }

  if (!body || typeof body !== 'object') {
    return ok200();
  }

  // ── Meta signature verification (rejects spoofed posts) ──
  // HMAC-SHA256 of raw body with META_APP_SECRET, header `x-hub-signature-256`.
  if (!SKIP_META_SIG_VERIFY) {
    const appSecret = process.env.META_APP_SECRET ?? '';
    const sigHeader = request.headers.get('x-hub-signature-256');
    if (!appSecret) {
      console.warn('[WEBHOOK POST] META_APP_SECRET not set — rejecting');
      return new NextResponse('Forbidden', { status: 403 });
    }
    if (!verifyMetaSignature(appSecret, sigHeader, rawJson)) {
      console.warn('[WEBHOOK POST] Meta signature mismatch — rejecting');
      return new NextResponse('Forbidden', { status: 403 });
    }
    console.log('[WEBHOOK POST] Meta signature OK');
  } else {
    console.log('[WEBHOOK POST] SKIP_META_SIGNATURE=1 — verification bypassed');
  }

  // ── Delivery-status events (sent / delivered / read / FAILED) ──
  // Meta posts these to the same webhook under value.statuses[]. We were
  // dropping them silently, so we had ZERO visibility into whether outbound
  // template/offer messages actually delivered (observed: API returns a wamid
  // but the message never arrives). Log them — especially failures with their
  // error code — so delivery problems are diagnosable.
  try {
    const statuses =
      (body as any)?.entry?.[0]?.changes?.[0]?.value?.statuses as any[] | undefined;
    if (Array.isArray(statuses) && statuses.length > 0) {
      for (const s of statuses) {
        const st = s?.status; // sent | delivered | read | failed
        const to = s?.recipient_id;
        const wamid = s?.id;
        if (st === 'failed') {
          const errs = (s?.errors || []).map((e: any) => `${e.code}:${e.title || e.message}`).join(' | ');
          console.warn(`[WEBHOOK STATUS] FAILED to=${to} wamid=${wamid} errors=[${errs}]`);
          // Operator alert rejected because the operator is outside the 24h
          // window (131047): ping them with the approved template (no-op until
          // OPERATOR_ALERT_TEMPLATE is set; the email backup already went out).
          if (isOperatorWindowFailure(s, OPERATOR_PHONE)) {
            // Owner 2026-12-21: send the approved template that matches the
            // rejected alert (new order / customer waiting). An alert of
            // neither kind falls back to the older generic ping.
            const sentTemplate = await sendTemplateForRejectedAlert(OPERATOR_PHONE, String(wamid ?? ''));
            const ping = sentTemplate === 'unknown_alert' ? await sendOperatorTemplatePing(OPERATOR_PHONE) : sentTemplate;
            console.log(`[WEBHOOK STATUS] operator 24h-window failure → template: ${ping}`);
          }
        } else {
          console.log(`[WEBHOOK STATUS] ${st} to=${to} wamid=${wamid}`);
        }
        // Supplier order messages: record the delivery report next to the order so a
        // message that never arrives can be diagnosed without server logs.
        if (wamid && typeof st === 'string') {
          try {
            const errs = (s?.errors || []).map((e: any) => `${e.code}:${e.title || e.message}`).join(' | ');
            const { createServiceClient: svc } = await import('@/lib/supabase');
            await svc()
              .from('order_supplier_notices')
              .update(st === 'failed' ? { delivery: 'failed', delivery_error: errs.slice(0, 300) } : { delivery: st })
              .eq('wamid', wamid);
          } catch { /* never block the webhook on this */ }
        }
      }
      return ok200();
    }
  } catch (e) {
    console.warn('[WEBHOOK STATUS] status parse error:', e);
  }

  // ── Parse + idempotency on the Meta wamid ──
  const parsed = parseIncomingMessage(body);
  if (!parsed) {
    // Status updates and other non-message events ack with 200.
    return ok200();
  }
  if (parsed.messageId && (await hasProcessedMessageSid(parsed.messageId))) {
    console.log(`[WEBHOOK POST] Duplicate wamid ${parsed.messageId} — ack without reprocess`);
    return ok200();
  }

  waitUntil(
    processWebhook(parsed).catch((err) => {
      console.error('[WEBHOOK POST] Processing error:', err);
    })
  );

  return ok200();
}

function ok200() {
  return new NextResponse('OK', { status: 200 });
}

// ============================================================
// Core processing logic
// ============================================================
async function processWebhook(parsed: ParsedIncomingMessage) {
  const { senderPhone: rawSenderPhone, senderName, messageType, messageId, channel } = parsed;
  // Meta can batch several messages into one delivery; the parser folds
  // same-sender extra texts into the turn (a double-text is one thought —
  // previously value.messages[1..] were silently lost).
  const messageText = [parsed.messageText, ...(parsed.extraTexts ?? [])]
    .filter((t) => t && t.trim())
    .join('\n');
  if (parsed.extraTexts?.length) {
    console.log(`[WEBHOOK] folded ${parsed.extraTexts.length} batched same-sender message(s) into one turn`);
  }
  if (parsed.droppedBatchMessages > 0) {
    console.warn(
      `[WEBHOOK] delivery batch had ${parsed.droppedBatchMessages} unfoldable message(s) (other sender / non-text) — dropped; investigate if recurring`
    );
  }
  const senderPhone = rawSenderPhone.startsWith('+')
    ? '+' + rawSenderPhone.slice(1).replace(/[^\d]/g, '')
    : '+' + rawSenderPhone.replace(/[^\d]/g, '');

  console.log(
    `[WEBHOOK] Message from ${senderPhone} → meta:${parsed.metaRecipientPhoneNumberId} | channel: ${channel} | type: ${messageType} | text: "${messageText.slice(0, 80)}"`,
  );

  // ── Operator commands ───────────────────────────────────
  const normalizedOperatorPhone = OPERATOR_PHONE.replace(/\D/g, '');
  const normalizedSenderPhone = senderPhone.replace(/\D/g, '');

  if (normalizedSenderPhone === normalizedOperatorPhone) {
    const command = parseOwnerCommand(messageText);
    if (command) {
      await handleOwnerCommand(command.command, command.args, senderPhone);
      return;
    }

    // Owner 2026-12-18: swipe-reply "/bot" on a customer's alert gives that
    // chat back to Sol without typing the number.
    if (parsed.contextId && /^\/bot\s*$/i.test(messageText.trim())) {
      const phone = await findAlertCustomer(parsed.contextId);
      if (phone) {
        await handleOwnerCommand('bot', phone, senderPhone);
        return;
      }
    }

    // Owner 2026-12-18: a swipe-reply on a hand-off / escalated-message alert
    // goes to that customer (see lib/operator-relay.ts). Anything starting with
    // "/" is never sent to a customer (a mistyped command gets the list below).
    if (parsed.contextId && messageType === 'text' && messageText.trim() && !messageText.trim().startsWith('/')) {
      const relay = await relayOperatorReply({
        contextId: parsed.contextId,
        operatorMessageId: messageId,
        text: messageText.trim(),
        send: (to, body) => sendWhatsAppMessage(to, body),
      });
      if (relay.status !== 'not_alert') {
        console.log(`[WEBHOOK] operator reply relay → ${relay.customerPhone}: ${relay.status}`);
        const note = relayConfirmation(relay.status, relay.customerPhone ?? '', SOL_DASHBOARD_URL);
        if (note) await sendWhatsAppMessage(senderPhone, note);
        return;
      }
    }

    // Marketing campaign approval: operator replies SI or NO to a pending campaign.
    // Accents are stripped before comparison so 'sí' / 'SÍ' all collapse to 'si'.
    const approvalWord = messageText.trim().toLowerCase().replace(/[áéíóú]/g, (c) =>
      ({ á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u' }[c] ?? c)
    );
    if (approvalWord === 'si' || approvalWord === 'no') {
      const handled = await handleMarketingApproval(approvalWord !== 'no');
      if (handled) return;
    }

    // Owner 2026-12-18: a PLAIN message (no swipe) goes to the customer when
    // exactly one is waiting; a plain "/bot" gives that one back to Sol. With
    // several waiting, the owner gets the list and is asked to swipe-reply.
    if (messageType === 'text' && messageText.trim()) {
      const plain = messageText.trim();
      const isBareBot = /^\/bot\s*$/i.test(plain);
      if (isBareBot || !plain.startsWith('/')) {
        const waiting = await listWaitingCustomers().catch(() => []);
        if (waiting.length === 1) {
          if (isBareBot) {
            await handleOwnerCommand('bot', waiting[0].phone, senderPhone);
            return;
          }
          const relay = await sendOperatorTextToCustomer({
            customerPhone: waiting[0].phone,
            operatorMessageId: messageId,
            text: plain,
            send: (to, body) => sendWhatsAppMessage(to, body),
          });
          console.log(`[WEBHOOK] operator plain reply → only waiting customer ${waiting[0].phone}: ${relay.status}`);
          const note = relayConfirmation(relay.status, waiting[0].phone, SOL_DASHBOARD_URL);
          if (note) await sendWhatsAppMessage(senderPhone, note);
          return;
        }
        if (waiting.length > 1) {
          await sendWhatsAppMessage(senderPhone, whichCustomerMessage(waiting));
          return;
        }
      }
    }

    // The operator line is the owner, never a customer: no sales reply, no lead,
    // no follow-ups. Anything that is not a command gets the command list.
    await sendWhatsAppMessage(
      senderPhone,
      [
        'No hay ningún cliente esperando.',
        'Comandos: /status · /order · /won +1… · /bot +1…',
      ].join('\n'),
    );
    return;
  }

  // ── Non-text messages ───────────────────────────────────
  if (messageType !== 'text' || !messageText.trim()) {
    await sendReplyForParsed(
      parsed,
      NON_TEXT_REPLY,
    );
    return;
  }

  // ── Rate limiting ───────────────────────────────────────
  if (processingPhones.has(senderPhone)) {
    console.log(`[WEBHOOK] Rate limit: skipping ${senderPhone} (already processing)`);
    return;
  }

  processingPhones.add(senderPhone);
  // Safety net: if try/finally below somehow fails to release the lock,
  // a 30s timer eventually clears it so the customer isn't permanently
  // shadow-banned. Real release happens in the finally block.
  const maxHoldTimer = setTimeout(
    () => processingPhones.delete(senderPhone),
    RATE_LIMIT_MAX_HOLD_MS
  );

  try {
    await processWebhookLocked(parsed, senderPhone, senderName, messageText, messageId, channel);
  } finally {
    clearTimeout(maxHoldTimer);
    processingPhones.delete(senderPhone);
  }
}

async function processWebhookLocked(
  parsed: ParsedIncomingMessage,
  senderPhone: string,
  senderName: string | null,
  messageText: string,
  messageId: string,
  channel: ParsedIncomingMessage['channel'],
) {
  // ── Conversation setup ──────────────────────────────────
  const conversation = await getOrCreateConversation(senderPhone, senderName ?? undefined);

  // ── Opted-out guard ────────────────────────────────────────
  // If customer previously opted out, treat new message as re-enrollment.
  if (conversation.opted_out === true) {
    console.log(`[WEBHOOK] ${senderPhone} previously opted out — re-enrolling on new message`);
    const { createServiceClient } = (await import('@/lib/supabase'));
    await createServiceClient().from('conversations').update({
      opted_out: false,
      opted_out_at: null,
      status: 'active',
      escalation_reason: null,
      updated_at: new Date().toISOString(),
    }).eq('id', conversation.id);
    conversation.opted_out = false;
    // Continue processing — Sol will greet them as a new customer
  }

  // ── Hourly abuse cap (per phone) ─────────────────────────
  const recentCount = await countRecentUserMessagesFromPhone(senderPhone, 60);
  if (recentCount >= HOURLY_MESSAGE_CAP) {
    console.warn(`[WEBHOOK] Rate cap hit for ${senderPhone}: ${recentCount} msgs in last hour`);
    const capGate = await storeInboundMessageGate(conversation.id, messageText, messageId);
    if (capGate.duplicate) return;
    // Notify + escalate exactly once per episode, keyed on the DURABLE
    // escalated flag (escalateConversation sets it) — not on an exact
    // `=== CAP` count match, which a burst could jump straight past
    // (39 → 41) leaving the customer silently dropped with no notice
    // and no operator alert.
    if (!conversation.escalated) {
      await sendReplyForParsed(
        parsed,
        'Ha alcanzado el límite de mensajes por hora. Un especialista le contactará pronto si es urgente.',
      );
      await escalateConversation(conversation.id, 'rate_cap_exceeded', messageText);
      try {
        await sendHandoffAlert(OPERATOR_PHONE, senderPhone, 'rate_cap_exceeded', messageText);
      } catch (alertErr) {
        console.error(`[WEBHOOK] rate-cap operator alert failed for ${senderPhone}:`, alertErr);
      }
    }
    return;
  }

  // ── Store user message — the insert IS the idempotency gate ────────
  // The early hasProcessedMessageSid check is a cheap fast-path for Meta
  // retries, but it's check-then-act: two lambda instances can both pass it
  // before either commits. The unique wamid index makes THIS insert the real
  // gate — a losing instance acks and stops before any AI call or reply
  // (the cross-instance duplicate-reply race).
  try {
    const gate = await storeInboundMessageGate(conversation.id, messageText, messageId);
    if (gate.duplicate) {
      console.log(`[WEBHOOK] Duplicate wamid ${messageId} lost insert race — ack without reply`);
      return;
    }
    console.log(`[WEBHOOK] Stored inbound message | conv=${conversation.id} | sid=${messageId}`);
  } catch (err) {
    console.error(`[WEBHOOK] storeMessage FAILED | conv=${conversation.id} | sid=${messageId}:`, err);
    throw err;
  }

  // ── Opt-out keywords (STOP, BAJA, CANCELAR, …) ───────────
  const trimmed = messageText.trim().toLowerCase();
  const matchedEs =
    OPT_OUT_KEYWORDS_EXACT_ES.has(trimmed) ||
    OPT_OUT_KEYWORDS_CONTAINS_ES.some((kw) => trimmed.includes(kw));
  const matchedEn =
    OPT_OUT_KEYWORDS_EXACT_EN.has(trimmed) ||
    OPT_OUT_KEYWORDS_CONTAINS_EN.some((kw) => trimmed.includes(kw));
  const isOptOut = matchedEs || matchedEn;

  if (isOptOut) {
    console.log(`[WEBHOOK] Opt-out from ${senderPhone}`);
    await optOutConversation(conversation.id);

    // Pick reply language by which keyword set actually matched. If both
    // matched (e.g. "stop" — present only in EN set) it's English; if only
    // ES matched it's Spanish; ambiguous goes to the customer's persisted
    // language, defaulting to Spanish (Oiikon's customer base).
    let replyLang: 'es' | 'en';
    if (matchedEs && !matchedEn) replyLang = 'es';
    else if (matchedEn && !matchedEs) replyLang = 'en';
    else {
      const persisted = (await loadCustomerProfile(senderPhone))?.language;
      replyLang = persisted === 'en' ? 'en' : 'es';
    }
    const optOutMsg = replyLang === 'en'
      ? 'Done! You have been unsubscribed. You will not receive any more messages from Oiikon. If you ever want to reach us again, just send us a message and we will be happy to help. Have a great day! 😊'
      : 'Listo, le hemos dado de baja. No recibirá más mensajes de Oiikon. Si algún día desea volver a contactarnos, puede escribirnos aquí y con gusto le atendemos. ¡Que tenga un excelente día! 😊';

    await sendReplyForParsed(parsed, optOutMsg);
    await sendHandoffAlert(OPERATOR_PHONE, senderPhone, 'user_opt_out', messageText);
    return;
  }

  // ── Human mode: notify operator, skip AI ───────────────
  // EXCEPTION: if the operator just sent a one-off text from the dashboard
  // (escalation_reason === OPERATOR_REPLY_REASON), AUTO-RESUME Sol on the
  // customer's reply so the conversation flows naturally. Real handoffs
  // (objection, opt-out, manual escalation) stay escalated.
  if (conversation.escalated) {
    if (conversation.escalation_reason === OPERATOR_REPLY_REASON) {
      console.log(
        `[WEBHOOK] Customer ${senderPhone} replied after operator text — auto-resuming Sol`
      );
      await deescalateConversation(conversation.id);
      // Refresh local view so downstream code (e.g. AI flow) sees post-resume state.
      conversation.escalated = false;
      conversation.escalation_reason = null;
      conversation.status = 'active';
      // Fall through to the AI flow below.
    } else {
      console.log(`[WEBHOOK] Conversation ${senderPhone} is escalated — forwarding to operator`);
      await sendEscalatedMessageAlert(OPERATOR_PHONE, senderPhone, messageText);
      // One short note per hand-off while nobody has answered yet.
      try {
        if (await needsHandoffWaitNote(conversation.id)) {
          const lang = (await loadCustomerProfile(senderPhone).catch(() => null))?.language === 'en' ? 'en' : 'es';
          await sendReplyForParsed(parsed, HANDOFF_WAIT_NOTE[lang]);
          // Stored with handoff_detected=true: it is not a human answer, so the
          // 30-min hand-off reminder still fires.
          await storeMessage(conversation.id, 'assistant', HANDOFF_WAIT_NOTE[lang], true);
        }
      } catch (err) {
        console.warn(`[WEBHOOK] hand-off wait note failed for ${senderPhone}:`, err);
      }
      return;
    }
  }

  // ── Store closed (owner 2026-12-24): fixed answer, no AI, no selling ──
  if (await isStoreClosed()) {
    const [history, profile] = await Promise.all([
      loadRecentMessages(conversation.id, 20),
      loadCustomerProfile(senderPhone).catch(() => null),
    ]);
    const lang = detectLanguageFromHistory(
      history.filter((m) => m.role === 'user').slice(-5).map((m) => m.content),
      profile?.language,
    );
    const closed = storeClosedReply({ text: messageText, lang, toldBefore: wasToldClosed(history), channel: 'whatsapp' });
    await sendReplyForParsed(parsed, closed.reply);
    await storeMessage(conversation.id, 'assistant', closed.reply, closed.existingOrder);
    if (closed.existingOrder) {
      await escalateConversation(conversation.id, STORE_CLOSED_REASON, messageText);
      await sendHandoffAlert(OPERATOR_PHONE, senderPhone, 'Tienda cerrada: cliente con un pedido ya hecho', messageText);
    }
    return;
  }

  // ── AI mode: generate Sol response ─────────────────────
  try {
    const [history, products, knowledgeEntries, customerProfile, alreadySentSkus, competitors, competitorStats, activeOffers, productCosts] = await Promise.all([
      loadRecentMessages(conversation.id, 20),
      loadAgentCatalog(),
      loadKnowledgeBase(),
      loadCustomerProfile(senderPhone),
      getRecentDispatchedSkus(conversation.id),
      loadCompetitorModels(),
      loadCompetitorStats(),
      loadActiveOffers(),
      loadProductCosts(),
    ]);

    // Fire-and-forget: learn from competitor mentions in this message.
    // Stored WITHOUT phone / conversation_id so aggregate stats can't be
    // de-anonymized. Extraction failure is a no-op by design.
    const recentUserMessages = history
      .filter((m) => m.role === 'user')
      .slice(-3, -1)
      .map((m) => m.content);
    waitUntil(extractCompetitorMention(
      messageText,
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
    const dispatchedPrompt =
      alreadySentSkus.length > 0
        ? `\nFOTOS YA ENVIADAS EN ESTA CONVERSACIÓN: [${alreadySentSkus.join(', ')}]\nNO incluyas [SEND_IMAGE:SKU] para estos SKUs — el cliente ya los tiene.\n`
        : '';

    // ── Classify intent (Haiku 4.5, ~400ms) — failures fall back to no hint ──
    const intent = await classifyIntent(historyWithoutLast, messageText);
    const intentHint = formatIntentHintForPrompt(intent, {
      returning: historyWithoutLast.some((m) => m.role === 'assistant'),
    });
    if (intent) {
      console.log(
        `[WEBHOOK] Intent for ${senderPhone}: stage=${intent.stage} prior_rec=${intent.prior_assistant_recommended} equipment=[${intent.equipment_mentioned.join(',')}]`
      );
    }

    // ── Deterministic language pinning ──────────────────────
    // Zero-cost heuristic over the last 5 user turns. Spanglish = Spanish
    // (we serve Cuban families). The resulting lock is injected at the
    // END of the system prompt so the model reads it last, as a hard
    // imperative. Catches the 17:20 ET prod bug where Sol replied in
    // English to "Hello! Que capacidad tiene...".
    const recentUserMsgs = [
      ...historyWithoutLast
        .filter((m) => m.role === 'user')
        .slice(-4)
        .map((m) => m.content),
      messageText,
    ];
    const detectedLang = detectLanguageFromHistory(
      recentUserMsgs,
      customerProfile?.language
    );
    const languageLock = formatLanguageLockForPrompt(detectedLang);
    console.log(
      `[WEBHOOK] Language pin for ${senderPhone}: ${detectedLang} (persisted=${customerProfile?.language ?? 'none'})`
    );
    // Persist the detection so subsequent turns inherit it as fallback
    // when the current message is SKU-only or emoji-only. Non-blocking.
    // Only es/en are persisted — customer_profiles.language drives the ES/EN
    // marketing-template variants; fr/ht customers stay per-turn detected
    // (and are naturally excluded from ES/EN blasts).
    if (
      (detectedLang === 'es' || detectedLang === 'en') &&
      customerProfile?.language !== detectedLang
    ) {
      waitUntil(
        upsertCustomerProfile(senderPhone, { language: detectedLang }).catch(
          (err) =>
            console.warn(
              `[WEBHOOK] language persist failed for ${senderPhone}:`,
              err
            )
        )
      );
    }

    // ── Turn-1 first-contact directive ──────────────────────
    // Most Oiikon customers arrive via Facebook ads whose WhatsApp CTA
    // pre-fills one of a handful of templates ("¿Qué productos ofrecen?",
    // "Hello! Can I get more info on this?", "Hola"). Without this block
    // Sol was treating those templates as real questions and dumping the
    // catalog on turn 1 — the opposite of what a trained salesperson does
    // with an ad-click lead. We check whether this is the very first turn
    // (historyWithoutLast is empty → the user message we're replying to is
    // their first ever) and, if so, inject a directive that routes Sol to
    // a warm greeting + ONE qualifying question. Detection is strict
    // (exact match after normalization) so real questions fall through to
    // the softer organic-first-contact directive that still forces an
    // intro but lets her answer the question.
    let firstContactDirective = '';
    let isTurn1AdArrival = false;
    if (historyWithoutLast.length === 0) {
      const built = buildFirstContactDirective(messageText, detectedLang);
      if (built) {
        firstContactDirective = built.directive;
        isTurn1AdArrival = built.adMatch != null;
        console.log(
          `[WEBHOOK] Turn-1 directive for ${senderPhone}: ` +
            (built.adMatch
              ? `ad_arrival variant=${built.adMatch.variant} language=${built.adMatch.language}`
              : `organic language=${detectedLang}`)
        );

        // Seed arrival_source into the structured read so later turns know
        // HOW the customer landed (ad vs organic). This is the only signal
        // that can't be recovered later from the transcript — once they've
        // exchanged a few messages, the ad opener is far up in the history
        // and Haiku would miss it. Seed it now, inline, as a merge so we
        // don't clobber anything else the Haiku extractor may have already
        // written.
        const arrivalSource = built.adMatch
          ? `facebook_ad:${built.adMatch.variant}`
          : 'organic';
        const seededReading = mergeReading(
          customerProfile?.reading ?? null,
          { arrival_source: arrivalSource },
          new Date().toISOString()
        );
        waitUntil(
          upsertCustomerProfile(senderPhone, { reading: seededReading }).catch(
            (err) =>
              console.warn(
                `[WEBHOOK] arrival_source seed failed for ${senderPhone}:`,
                err
              )
          )
        );

        // Coarse ad attribution when Meta DROPPED the referral. The opener is an
        // unambiguous ad TEMPLATE (e.g. "Can I get more info on this?", "Quiero
        // más información", "¿Qué productos ofrecen?") — nobody types those
        // organically — but no CTWA referral arrived (no ad_source, no ctwa_clid).
        // ~30% of real ad leads landed this way and were miscounted as "organic",
        // blinding spend analysis. We can't know WHICH ad, but we DO know it's
        // ad-driven, so stamp a coarse ad_source. The real referral block below
        // overwrites this with the precise source whenever a referral IS present.
        // Pure greetings (fb_greet_*) are excluded — those are genuinely ambiguous.
        const isDefiniteAdTemplate =
          built.adMatch != null && /^fb_(info|products)_/.test(built.adMatch.variant);
        if (isDefiniteAdTemplate && !parsed.referral) {
          waitUntil(
            updateConversationFields(conversation.id, {
              ad_source: `ad | template:${built.adMatch!.variant} | (sin referral de Meta)`,
            }).catch((err) =>
              console.warn(`[WEBHOOK] coarse ad attribution failed for ${senderPhone}:`, err)
            )
          );
          console.log(
            `[WEBHOOK] coarse ad attribution (Meta sent no referral) for ${senderPhone}: template:${built.adMatch!.variant}`
          );
        }
      }

      // Also seed user_timezone on turn 1 — derived from the phone country
      // code via timezoneFromPhone. This is BEFORE Haiku has had a chance to
      // extract anything, so the followup cron (which runs 18h later) has a
      // tz even for brand-new conversations. Skip if we already have one
      // stored (operator might have corrected it manually).
      if (!customerProfile?.user_timezone) {
        const seededTz = timezoneFromPhone(senderPhone);
        waitUntil(
          upsertCustomerProfile(senderPhone, { user_timezone: seededTz }).catch(
            (err) =>
              console.warn(
                `[WEBHOOK] user_timezone seed failed for ${senderPhone}:`,
                err
              )
          )
        );
        console.log(
          `[WEBHOOK] Seeded user_timezone=${seededTz} for ${senderPhone}`
        );
      }
    }

    // ── Ad referral — process on EVERY message that carries one ────────────
    // NOT gated on turn-1: a RETURNING customer can click a NEW ad, and their
    // conversation already has history. Gating this on turn-1 left returning
    // ad-clickers with a cold generic answer and a null ad_source (real case:
    // Julio first wrote in April, came back via a new ad in June → Sol asked
    // "¿qué necesita alimentar?" as if it had never met him). Here we (a)
    // refresh ad attribution on every click, (b) inject the ad's product, and
    // (c) greet a returning customer back instead of interrogating from zero.
    const returningCustomer = historyWithoutLast.length > 0;
    // Tienda Cuba ad (owner 2026-12-18: the Cuba ad goes to the diaspora).
    // Known here, before the U.S. ad directives, so those can stay out of a
    // Cuba chat. Staged rollout: live for every customer only when
    // CUBA_WHATSAPP_ENABLED=true; otherwise only chats marked is_test.
    const cubaWhatsAppOn =
      (process.env.CUBA_WHATSAPP_ENABLED ?? '').toLowerCase() === 'true' || conversation.is_test === true;
    // A fresh ad click is a Cuba chat when the ad is on site_settings
    // 'cuba_ad_ids' (owner 2026-12-18: Meta may reword the ad) or, with
    // 'cuba_ad_spanish_default' on, when the customer writes in Spanish
    // (owner 2026-12-19: our ads are Cuba ads). Settings read only for ad clicks.
    const cubaAdRules =
      String(parsed.referral?.sourceType ?? '').toLowerCase() === 'ad' ? await loadCubaAdRules() : null;
    const cubaAdClick = cubaAdClickReason({
      sourceType: parsed.referral?.sourceType,
      sourceId: parsed.referral?.sourceId,
      lang: detectedLang,
      rules: cubaAdRules,
    });
    if (cubaAdClick) console.log(`[WEBHOOK] Cuba ad click for ${senderPhone} (by ${cubaAdClick})`);
    const cubaAdById = cubaAdClick !== null;
    const fromCubaAd =
      cubaAdById ||
      isCubaAdSource([
        (conversation as unknown as { ad_source?: string | null }).ad_source,
        parsed.referral?.headline,
        parsed.referral?.body,
        parsed.referral?.sourceUrl,
      ]);
    const cubaAdChat = cubaWhatsAppOn && fromCubaAd;
    let cubaAdProductName: string | null = null;
    // Welcome-back directive for a customer returning after a 3+ day gap.
    // Used for BOTH organic returns AND ad returns whose product can't be
    // resolved — so a returning ad-clicker is never cold-started (the Julio
    // regression). Returns '' for active/new conversations.
    const buildGapWelcomeBack = (): string => {
      const lastPrior = historyWithoutLast[historyWithoutLast.length - 1];
      const gapDays = lastPrior ? (Date.now() - Date.parse(lastPrior.created_at)) / 86_400_000 : 0;
      if (gapDays < 3) return '';
      console.log(`[WEBHOOK] Returning customer ${senderPhone} after ${Math.round(gapDays)}d gap`);
      return (
        `\n\n=== CLIENTE QUE REGRESA ===\n` +
        `Este cliente ya te había escrito antes (hace ${Math.round(gapDays)} días) y vuelve ahora. ` +
        `Salúdalo de vuelta con calidez ("¡Qué gusto verlo de nuevo!"), retoma el interés previo que veas en el historial ` +
        `(no le preguntes de cero lo que ya respondió), responde su mensaje y avanza hacia el cierre. NO lo trates como cliente nuevo.`
      );
    };
    // Product from THIS message's FRESH ad click. It overrides any stale
    // history-derived hint below: a returning customer who once asked about
    // the E1000 months ago but just clicked a DIFFERENT ad wants the NEW
    // product, not the old one. Fresh action beats old history.
    let currentAdProductSku: string | null = null;
    if (parsed.referral) {
      const r = parsed.referral;
      const adSource = markCubaAdSource(
        [r.sourceType, r.headline, r.sourceUrl].filter(Boolean).join(' | ').slice(0, 490) || null,
        cubaAdById || isCubaAdSource([r.headline, r.body, r.sourceUrl])
      );
      if (adSource || r.ctwaClid) {
        waitUntil(
          updateConversationFields(conversation.id, {
            ad_source: adSource,
            ctwa_clid: r.ctwaClid ?? null,
          }).catch((err) => console.warn(`[WEBHOOK] ad attribution save failed for ${senderPhone}:`, err))
        );
        console.log(`[WEBHOOK] CTWA attribution saved for ${senderPhone}: ${adSource?.slice(0, 80)} clid=${r.ctwaClid ?? '—'}`);
      }

      // Resolve the ad's PRODUCT: the destination URL → an oiikon product page,
      // else the ad HEADLINE (what CTWA actually sends for fb.me / instagram.com
      // links — the sourceUrl is the IG/FB post, not an oiikon URL).
      const SKU_FROM_AD = /\b([EF]\d{3,4}[A-Z]{0,5})\b/;
      let adProductName: string | null = null;
      let adProductSku: string | null = null;
      const refUrl = r.sourceUrl ?? null;
      if (refUrl) {
        try {
          const prod = await resolveProductFromUrl(refUrl);
          if (prod) {
            adProductName = prod.name;
            adProductSku = prod.sku;
          }
        } catch (err) {
          console.warn(`[WEBHOOK] CTWA product resolve failed for ${senderPhone}:`, err);
        }
      }
      if (!adProductSku && r.headline) {
        const sku = r.headline.match(SKU_FROM_AD)?.[1]?.toUpperCase() ?? null;
        if (sku) {
          adProductSku = sku;
          adProductName = r.headline.trim();
        }
      }
      // Meta sent no headline → resolve the product from the ad URL. First the
      // operator-maintained map (Ed's ground truth per ad; works on the FIRST
      // lead of a brand-new ad), then our own conversation history of the same
      // URL (e.g. Geo, fb.me/6LqKWPscm — seen WITH the product on other leads).
      if (!adProductName && refUrl) {
        const mapped = await resolveAdProductFromMap(refUrl).catch(() => null);
        if (mapped) {
          adProductName = mapped.name;
          adProductSku = mapped.sku;
          console.log(`[WEBHOOK] ad product from URL map for ${senderPhone}: ${mapped.sku ?? mapped.name}`);
        }
      }
      if (!adProductName && refUrl) {
        const hist = await resolveAdProductFromUrlHistory(refUrl).catch(() => null);
        if (hist) {
          adProductName = hist.name;
          adProductSku = hist.sku;
          console.log(`[WEBHOOK] ad product recovered from URL history for ${senderPhone}: ${hist.sku ?? hist.name}`);
        }
      }
      if (adProductName && cubaAdChat) {
        // Cuba ad: the Tienda Cuba first-reply directive (below) names the
        // product; the U.S. one here (coupon, U.S. link, price anchor) must not.
        cubaAdProductName = adProductName;
        currentAdProductSku = adProductSku;
      } else if (adProductName) {
        currentAdProductSku = adProductSku; // fresh ad — takes priority below
        const priceAsk =
          /\b(how much|price|cost|cu[aá]nto|precio|vale|cuesta|prix|konbyen|pri)\b/i.test(messageText);
        firstContactDirective +=
          `\n\n=== PRODUCTO DEL ANUNCIO (contexto de llegada) ===\n` +
          `(Esta instrucción MANDA sobre cualquier apertura genérica de arriba — ya sabes exactamente qué producto le interesa.) ` +
          (returningCustomer
            ? `(Este cliente YA te había escrito antes y vuelve por un anuncio nuevo — salúdalo de vuelta con calidez ("¡Qué gusto verlo de nuevo!"), NO lo trates como nuevo ni repitas preguntas que ya respondió en el historial.) `
            : '') +
          `El cliente hizo clic en un anuncio del producto **${adProductName}**` +
          (adProductSku ? ` (SKU ${adProductSku})` : '') +
          `. YA SABES qué producto le interesa — abre reconociéndolo por nombre. ` +
          (priceAsk
            ? `Acaba de preguntar el PRECIO: dáselo DIRECTO de ESE equipo (precio + link + [SEND_IMAGE:SKU]) y cierra con UNA pregunta corta de uso. NO abras genérico ni escondas el precio. Si ese equipo está agotado, ofrece la alternativa en stock más cercana.`
            : `AYÚDALO PRIMERO — sé práctico, no lo interrogues: dale los DATOS ÚTILES de ESE equipo en términos cotidianos (qué puede mantener andando: nevera, ventiladores, luces, TV…) + precio + link + [SEND_IMAGE:SKU]. SOLO DESPUÉS, una pregunta de uso corta y OPCIONAL para afinar ("¿es para su casa, un RV, o el trabajo?") — nunca como condición para darle valor. NO hagas que el comprador adivine ni responda un cuestionario antes de ayudarlo. Si está agotado, ofrece la alternativa en stock más cercana.`) +
          ` ⚠️ OFERTA OBLIGATORIA: si el bloque de OFERTAS (en contexto) trae un cupón válido para ESE equipo, INCLÚYELO SIEMPRE en esta apertura — formato ~precio~ *precio con descuento* + código + link con ?promo=CODIGO. Un lead de anuncio que ve el descuento convierte más; omitirlo regala la venta. (Si no hay oferta en el bloque, precio normal sin inventar descuentos.)`;
        if (adProductSku) {
          waitUntil(
            updateConversationFields(conversation.id, { product_interest: adProductSku }).catch(
              (err) => console.warn(`[WEBHOOK] product_interest seed failed for ${senderPhone}:`, err)
            )
          );
        }
        console.log(`[WEBHOOK] CTWA ad → product ${adProductSku ?? adProductName} for ${senderPhone} returning=${returningCustomer} priceAsk=${priceAsk}`);
      } else if (returningCustomer) {
        // Referral present but the ad product was unresolvable — still
        // welcome a returning customer back instead of cold-starting them.
        firstContactDirective += buildGapWelcomeBack();
      }
    } else if (returningCustomer) {
      // Returning after a long gap, WITHOUT a new ad: welcome them back.
      firstContactDirective += buildGapWelcomeBack();
    }

    // ── Per-turn dynamic directives ─────────────────────────
    // Computed from: how many user turns we've had, the latest reading,
    // and the raw text of this message. Emits a short block that tells
    // Sol to soft-close when the customer is ready, or to pivot once
    // before backing off when the customer rejects. Empty string when no
    // rule applies — the prompt assembly handles that gracefully.
    const userTurnCount =
      historyWithoutLast.filter((m) => m.role === 'user').length + 1; // +1 for current msg
    const dynamicDirectives = buildDynamicDirectives({
      userTurnCount,
      intentStage: customerProfile?.reading?.intent_stage ?? undefined,
      lastUserText: messageText,
      // Re-inject the known product EVERY turn so a bare "¿precio?" resolves to
      // that unit, not a generic catalog. A FRESH ad click on this message wins
      // over any history-derived product (don't assume the old E1000 when they
      // just landed from a different ad).
      knownProductHint: cubaAdChat
        ? null
        : currentAdProductSku ??
        deriveKnownProductHint({
          history: historyWithoutLast,
          adSource: (conversation as { ad_source?: string | null }).ad_source ?? null,
          productInterest: (conversation as { product_interest?: string | null }).product_interest ?? null,
        }),
    });
    if (dynamicDirectives) {
      console.log(
        `[WEBHOOK] Dynamic directives for ${senderPhone}: ` +
          `turnCount=${userTurnCount} ` +
          `stage=${customerProfile?.reading?.intent_stage ?? 'none'} ` +
          `rules=${dynamicDirectives.split('\n').length - 1}`
      );
    }

    // Order status: an order number in the customer's recent messages is
    // loaded and verified (sender phone must match the order) so Sol answers
    // "¿dónde está mi pedido?" herself. Fails soft to '' on any error.
    let orderBlock = '';
    let orderVerified = false;
    try {
      const orderView = await lookupOrderForCustomer({
        recentUserTexts: recentUserMsgs,
        channel: 'whatsapp',
        senderPhone,
      });
      orderBlock = formatOrderForPrompt(orderView);
      orderVerified = !!orderView?.verified;
    } catch (err) {
      console.warn(`[WEBHOOK] order lookup failed for ${senderPhone}:`, err);
    }

    // ── Tienda Cuba on WhatsApp (owner decision 2026-12-17) ──
    // Same rules as the website chat: only when the customer brought up Cuba,
    // Sol gets the Tienda Cuba facts and answers for a buyer outside Cuba
    // (oiikon.com/cuba, card on TropiPay, no PayPal/pay-links, no business or
    // resale). Unlike the web chat, a hand-off to the owner IS allowed here —
    // he answers in this same WhatsApp thread. Every other chat is unchanged
    // (the USA-only Cuba filter in generateSolResponse stays on).
    const cubaUserTexts = [
      ...historyWithoutLast.filter((m) => m.role === 'user').map((m) => m.content),
      messageText,
    ];
    // Staged rollout: live for every customer only when CUBA_WHATSAPP_ENABLED
    // =true (owner switch); until then ONLY chats marked is_test (the owner's
    // own test number) get it, so the answers can be checked on real WhatsApp
    // without changing anything for customers.
    let cubaFacts: CubaStoreFacts | null = null;
    if (fromCubaAd) console.log(`[WEBHOOK][cuba] conv=${conversation.id} Cuba ad click → Cuba mode`);
    if (
      cubaWhatsAppOn &&
      (fromCubaAd ||
        isCubaContext(
          cubaUserTexts,
          historyWithoutLast.filter((m) => m.role === 'assistant').map((m) => m.content)
        ))
    ) {
      try {
        cubaFacts = await loadCubaStoreFacts();
      } catch (err) {
        console.warn(`[WEBHOOK][cuba] store facts failed for ${senderPhone}:`, err);
      }
      if (!cubaFacts) console.warn(`[WEBHOOK][cuba] conv=${conversation.id} Cuba topic but store facts unavailable — USA-only filter stays on`);
    }
    const usDelivery = wantsUsDelivery(history);
    const cubaStoreBlock = cubaFacts
      ? formatCubaStoreBlock(cubaFacts, { channel: 'whatsapp', fromCubaAd: cubaAdChat }) + (usDelivery ? US_DELIVERY_DIRECTIVE : '')
      : '';
    const cubaActive = cubaStoreBlock.length > 0;
    // Owner-approved lessons for this kind of chat (cached 10 min; fails soft).
    const learnedBehaviors = await getLearnedBehaviorsBlock(cubaActive ? 'cuba' : 'usa');
    // Owner 2026-12-19: "Only Spanish". Every Tienda Cuba chat is answered in
    // Spanish, whatever language the customer or Meta's preset ad text used.
    // Other chats keep the customer's language.
    const replyLang: typeof detectedLang = cubaActive ? 'es' : detectedLang;
    const replyLanguageLock = cubaActive ? formatLanguageLockForPrompt('es') : languageLock;
    if (cubaActive && detectedLang !== 'es') console.log(`[WEBHOOK][cuba] conv=${conversation.id} customer language ${detectedLang} → replying in Spanish (Cuba chat)`);
    // First reply of a Cuba chat, or a fresh click on a Cuba ad: the U.S.
    // turn-1 directive (price anchor, free U.S. shipping, 30-day returns) is
    // replaced by the Tienda Cuba one (owner 2026-12-18).
    if (cubaActive && (historyWithoutLast.length === 0 || (cubaAdChat && parsed.referral))) {
      firstContactDirective = formatCubaArrivalDirective({
        fromCubaAd: cubaAdChat,
        adProduct: cubaAdProductName,
        adText: [parsed.referral?.headline, parsed.referral?.body].filter(Boolean).join(' — '),
        returning: historyWithoutLast.length > 0,
      });
      console.log(`[WEBHOOK][cuba] conv=${conversation.id} Tienda Cuba first-reply directive (ad=${cubaAdChat})`);
    }

    const { message: aiMessage, handoffReason: rawHandoffReason, metrics } = await generateSolResponse(
      historyWithoutLast,
      messageText,
      catalog,
      kbPrompt,
      profilePrompt + dispatchedPrompt,
      intentHint,
      competitorPrompt,
      replyLanguageLock,
      firstContactDirective,
      dynamicDirectives + orderBlock,
      'whatsapp',
      learnedBehaviors,
      cubaStoreBlock
    );
    let handoffReason = rawHandoffReason;

    // ── Funnel metrics — log for analytics (not sent to customer) ──
    // Internal tags `[METRIC: ...]` are already stripped from `aiMessage`.
    if (metrics.length > 0) {
      console.log(
        `[METRICS] ${senderPhone} conv=${conversation.id}: ${metrics.join(' | ')}`
      );
    }

    // ── Extract [SEND_IMAGE:SKU] tags, strip duplicates already sent ──
    const { text: taglessMessage, skus: rawSkus } = extractImageTags(aiMessage);

    // ── [RESTOCK_ALERT: SKU]: customer accepted a back-in-stock notice ──
    // Strip the tag and record the interest; the inventory-sync cron alerts
    // the operator when the product comes back in stock.
    const restock = extractRestockTags(taglessMessage);
    const extractedMessage = restock.text;
    if (restock.skus.length > 0) {
      waitUntil(
        recordRestockInterest({
          skus: restock.skus,
          channel: 'whatsapp',
          conversationId: conversation.id,
          contact: senderPhone,
          validSkus: restockableSkus(products),
        }).then((n) => {
          if (n > 0) console.log(`[WEBHOOK] restock interest recorded ${senderPhone} conv=${conversation.id}: ${restock.skus.join(',')}`);
        }).catch((err) => console.warn('[WEBHOOK] restock interest failed:', err))
      );
    }

    const sentSet = new Set(alreadySentSkus);
    const imageSkus = rawSkus.filter((s) => !sentSet.has(s.toUpperCase()));

    // ── Auto-image fallback (guarantee: recommendation → photo) ──
    // Sol frequently links a product but FORGETS the [SEND_IMAGE:SKU] tag
    // (observed: 66 link replies / 7d, 0 images sent). When the reply contains
    // a product link but produced no image SKUs, resolve the SKU from the link
    // and dispatch its photo anyway — so a recommendation is always followed by
    // an image, without depending on the LLM remembering the tag. Dedup still
    // applies (skips SKUs already photographed in this conversation).
    if (imageSkus.length === 0) {
      const linkMatches = aiMessage.match(/https?:\/\/(?:www\.)?oiikon\.com\/product\/[^\s)\]]+/gi) || [];
      for (const link of linkMatches) {
        try {
          const resolved = await resolveProductFromUrl(link);
          const sku = resolved?.sku?.toUpperCase();
          if (sku && !sentSet.has(sku) && !imageSkus.includes(sku)) {
            imageSkus.push(sku);
          }
        } catch { /* best-effort */ }
      }
    }

    // ── Last-line-of-defense: normalize WhatsApp formatting ─────
    // Deterministic cleanup for the 3 patterns that render as literal broken
    // code when the prompt drifts (`**bold**` → `*bold*`, `~~strike~~` →
    // `~strike~`) plus table detection for observability. Runs for every
    // outbound message so the customer never sees a visible `**`.
    const { text: normalizedMessage, fixes: formatFixes } =
      normalizeWhatsAppFormatting(extractedMessage);
    if (formatFixes.length > 0) {
      console.warn(
        `[WEBHOOK] Format fixes applied for ${senderPhone} conv=${conversation.id}: ${formatFixes.join(',')}`
      );
    }

    // ── Pay-by-link: turn [[PAYLINK items=SKU:qty coupon=CODE]] markers into a
    // real PayPal tap-to-pay URL (price + coupon resolved server-side, margin-
    // safe). A raw marker is never sent; on failure we alert the operator so a
    // hot lead is contacted manually instead of silently dropped.
    let cleanMessage = normalizedMessage;
    // Tienda Cuba chat: NEVER build a PayPal pay-link or price-match (U.S.
    // store payment rails must never receive a Cuba order). Any marker the
    // model emitted is removed by the residual-tag strip below.
    if (!cubaActive) {
      // Pay-link / post-payment templates only exist in es/en — map fr/ht → en.
      const payLang: 'es' | 'en' = detectedLang === 'es' ? 'es' : 'en';
      const pl = await applyPayLinkMarkers(normalizedMessage, payLang, senderPhone);
      cleanMessage = pl.text;
      if (pl.built > 0 || pl.failed > 0) {
        console.log(
          `[PAYLINK] ${senderPhone} conv=${conversation.id} built=${pl.built} failed=${pl.failed} :: ${pl.details.join(' ; ')}`
        );
        if (pl.failed > 0) {
          try {
            await sendWhatsAppMessage(
              OPERATOR_PHONE,
              `⚠️ No se pudo generar el link de pago para ${senderPhone} (conv ${conversation.id}). Contáctalo manualmente. Detalle: ${pl.details.join(' ; ')}`
            );
          } catch {
            /* best-effort operator alert */
          }
        }
      }

      // Price match: [[PRICEMATCH sku=… competitor=… fl=…]] → server decides
      // match / already-cheaper / hold-the-line (margin floor enforced server-
      // side; cost never reaches the LLM) and writes the customer line.
      const pm = await applyPriceMatchMarkers(cleanMessage, payLang, senderPhone);
      cleanMessage = pm.text;
      if (pm.built > 0 || pm.failed > 0) {
        console.log(
          `[PRICEMATCH] ${senderPhone} conv=${conversation.id} built=${pm.built} failed=${pm.failed} :: ${pm.details.join(' ; ')}`
        );
      }
    }

    // Defense-in-depth: strip any residual internal tag the downstream
    // extractors could miss (a malformed [SEND_IMAGE...] without a valid SKU,
    // or a leftover [[PAYLINK...]]) so it can NEVER reach the customer.
    cleanMessage = replaceProofVideoTags(cleanMessage)
      .replace(/\[\[?\s*(SEND_IMAGE|PAYLINK|PRICEMATCH|PROOF_VIDEO|RESTOCK_ALERT|LEAD_CARD)\b[^\]]*\]\]?/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    // ── Tienda Cuba guards (same as the website chat, minus the WhatsApp strip) ──
    if (cubaActive) {
      const links = oneStorePerReply(cleanMessage, cubaFacts, usProductsFor(products), usDelivery, 'es');
      if (links.action !== 'none') console.warn(`[WEBHOOK][cuba] conv=${conversation.id} one store per reply: ${links.action}`);
      cleanMessage = links.text;
      const stock = stripInCubaStockClaims(cleanMessage);
      if (stock.removed) console.warn(`[WEBHOOK][cuba] conv=${conversation.id} removed "ya está en Cuba" phrasing`);
      cleanMessage = stock.text;
      const biz = enforceCubaBusinessRule(cubaUserTexts, cleanMessage, 'es');
      if (biz.enforced) {
        console.warn(`[WEBHOOK][cuba] conv=${conversation.id} business/resale request — fixed decline sent`);
        // A business/resale request is declined, never handed to a person.
        if (handoffReason) handoffReason = null;
      }
      cleanMessage = biz.text;
      console.log(`[WEBHOOK][cuba] conv=${conversation.id} cuba block used; handoff=${handoffReason ?? 'none'}`);
    }

    // ── Pre-send validation gate (lib/validate-reply.ts) ─────────────
    // Deterministic enforcement of the non-negotiables: no out-of-stock /
    // discontinued product pitched with price+link, no model-invented PayPal
    // URL (only URLs the pay-link builder just produced may survive), no
    // marker leakage. Checkout URLs present BEFORE applyPayLinkMarkers ran
    // were written by the model itself — always fake.
    {
      const v = validateSolReply(cleanMessage, products, {
        hallucinatedPaymentUrls: extractCheckoutUrls(normalizedMessage),
        // Tienda Cuba: the ad already shows the price, and the owner's Cuba
        // style answers with product + price (owner 2026-12-18).
        holdPriceAndLink: isTurn1AdArrival && !cubaActive,
        orderContext: orderVerified,
        language: replyLang === 'en' || replyLang === 'fr' || replyLang === 'ht' ? replyLang : 'es',
        // Tienda Cuba: no payment URL of any kind in the chat, and the Cuba
        // store's own (pre-order) products may be pitched.
        forbidAllPaymentUrls: cubaActive || undefined,
        allowSkus: cubaActive ? cubaSellableSkus(cubaFacts) : undefined,
      });
      if (v.violations.length > 0) {
        console.warn(
          `[VALIDATOR] ${senderPhone} conv=${conversation.id} :: ${v.violations.map((x) => `${x.rule}(${x.detail})`).join(' ; ')}`
        );
        cleanMessage = v.text;
        if (v.blockedSkus.length > 0) {
          // Don't send the photo of a product whose pitch we just blocked.
          const blocked = new Set(v.blockedSkus.map((s) => s.toUpperCase()));
          for (let i = imageSkus.length - 1; i >= 0; i--) {
            if (blocked.has(imageSkus[i].toUpperCase())) imageSkus.splice(i, 1);
          }
        }
      }
    }

    // ── AI disclosure on the first reply (owner 2026-12-17) ──
    {
      const d = ensureFirstReplyDisclosure(
        cleanMessage,
        !historyWithoutLast.some((m) => m.role === 'assistant'),
        replyLang
      );
      if (d.added) console.log(`[WEBHOOK] conv=${conversation.id} added AI disclosure to first reply`);
      cleanMessage = d.text;
    }

    // ── Handle HANDOFF ───────────────────────────────────
    if (handoffReason) {
      console.log(`[WEBHOOK] Handoff detected for ${senderPhone}: ${handoffReason}`);
      await escalateConversation(conversation.id, handoffReason, messageText);
      await storeMessage(conversation.id, 'assistant', cleanMessage, true);
      await sendReplyForParsed(parsed, cleanMessage);
      // Operator alert is a POST-reply side effect — wrap it so a failed alert
      // can't fall through to the outer catch and send the customer a
      // contradictory "técnico" fallback after they already got the answer.
      try {
        await sendHandoffAlert(OPERATOR_PHONE, senderPhone, handoffReason, messageText);
      } catch (alertErr) {
        console.error(`[WEBHOOK] handoff alert failed for ${senderPhone}:`, alertErr);
      }
    } else {
      // ── Normal AI response ──────────────────────────────
      await storeMessage(conversation.id, 'assistant', cleanMessage);
      await sendReplyForParsed(parsed, cleanMessage);

      // ── Dispatch product images (WhatsApp only, best-effort) ──
      // Only record SKUs that ACTUALLY had at least one image sent. The old
      // code recorded the full request list, so a SKU with no usable image,
      // a Meta send failure, or a SKU dropped by the per-reply cap would
      // still be marked as "FOTOS YA ENVIADAS" — Sol then refused to retry
      // and the customer never got the photo.
      if (channel === 'whatsapp' && imageSkus.length > 0) {
        waitUntil(
          dispatchProductImages(parsed, senderPhone, imageSkus)
            .then((delivered) => {
              if (delivered.length > 0) {
                return recordDispatchedSkus(conversation.id, delivered);
              }
            })
            .catch((err) => console.warn('[WEBHOOK] image dispatch failed:', err))
        );
      }
    }

    // ── Background learning: profile facts + KB suggestions ─
    const fullHistory = [
      ...history,
      { id: '', conversation_id: conversation.id, role: 'assistant' as const, content: cleanMessage, handoff_detected: !!handoffReason, created_at: new Date().toISOString() },
    ];
    waitUntil(
      runBackgroundLearning(conversation.id, senderPhone, fullHistory, customerProfile, cubaActive).catch((err) =>
        console.warn('[learning] background job failed:', err)
      )
    );

  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === 'APIConnectionTimeoutError' ||
        err.message.toLowerCase().includes('timeout') ||
        err.message.toLowerCase().includes('timed out'));
    console.error(
      `[WEBHOOK] AI error for ${senderPhone} (timeout=${isTimeout}):`,
      err
    );

    // Sol's AI call failed (Anthropic outage / credits lapsed / key revoked).
    // Don't let the lead vanish: escalate so the thread lands in the dashboard
    // handoff queue AND the customer's next message forwards to the operator
    // instead of hitting the still-broken AI. Ed runs `/bot {phone}` to resume
    // Sol once the API recovers. Best-effort — must not mask the original error.
    try {
      await escalateConversation(conversation.id, 'ai_failure', messageText);
    } catch (escErr) {
      console.error(`[WEBHOOK] ai_failure escalation failed for ${senderPhone}:`, escErr);
    }

    const fallback = isTimeout
      ? 'Estoy tardando más de lo normal en responder. ¿Podría repetir su mensaje? Si persiste, un especialista le contactará.'
      : 'Lo siento, tuve un problema técnico. Por favor intente de nuevo en un momento. Si el problema persiste, un especialista le contactará pronto.';
    try {
      await sendReplyForParsed(parsed, fallback);
      // Persist the fallback so assistant rows DON'T silently stop during an AI
      // outage. Previously a failure left only the inbound user row, making the
      // conversation look dead in the DB and hiding the outage from monitoring.
      await storeMessage(conversation.id, 'assistant', fallback);
    } catch (sendErr) {
      console.error(`[WEBHOOK] fallback sendMessage failed for ${senderPhone}:`, sendErr);
    }

    // Operator heartbeat — debounced. The escalation above is the durable
    // per-lead record; here we only ping Ed once per window so a broad outage
    // doesn't bury him in identical alerts. Without this the overnight outage
    // on 2026-05-27 stranded 3 warm E3800LFP leads with no one alerted.
    const nowMs = Date.now();
    if (nowMs - lastAiFailureAlertAt > AI_FAILURE_ALERT_WINDOW_MS) {
      lastAiFailureAlertAt = nowMs;
      try {
        await sendWhatsAppMessage(
          OPERATOR_PHONE,
          [
            '⚠️ Sol no pudo responder (falla de IA).',
            `Cliente: ${senderPhone}`,
            `Pregunta: "${messageText.slice(0, 120)}"`,
            '',
            'La conversación quedó escalada. Responde al cliente y usa',
            `"/bot ${senderPhone}" para devolver a Sol cuando la IA se recupere.`,
          ].join('\n'),
        );
      } catch (alertErr) {
        console.error('[WEBHOOK] ai_failure operator alert failed:', alertErr);
      }
    }
  }
}

// ============================================================
// Background learning (customer profile + KB suggestions)
// ============================================================
async function runBackgroundLearning(
  conversationId: string,
  phone: string,
  history: Message[],
  existingProfile: CustomerProfile | null,
  // Tienda Cuba chat: never turn its answers into knowledge-base suggestions
  // (they would leak Cuba facts into U.S. answers) — same as the web chat.
  cubaChat = false
) {
  // Allow extraction from the very first [user, assistant] pair so turn 2
  // inherits a `reading` from turn 1. Lead-scoring still needs more
  // context and gates itself internally (scoreLeadQuality checks its own
  // history length), as does KB-suggestion extraction.
  if (history.length < 2) return;

  const [facts, suggestions, leadScore] = await Promise.all([
    extractCustomerFacts(history, existingProfile),
    cubaChat ? Promise.resolve([]) : extractKBSuggestions(history),
    scoreLeadQuality(history),
  ]);

  if (facts) {
    // `language` is intentionally NOT written here — the deterministic
    // heuristic in the main webhook path owns it. Letting Haiku override
    // would re-introduce the exact drift that caused the 17:20 ET prod
    // bug (customer wrote Spanglish, Haiku decided "en", Sol replied
    // in English to a Spanish speaker).
    //
    // `reading` from extractCustomerFacts was merged against the profile
    // snapshot loaded BEFORE this extraction ran — on turn 1 the inline
    // arrival_source seed (a concurrent waitUntil) lands in that window,
    // and persisting the stale-snapshot object would clobber it. Re-read
    // the profile NOW and re-merge: mergeReading's null-preserves-existing
    // rule keeps the seeded arrival_source (Haiku never emits one), while
    // the fresh Haiku read still wins on every field it actually set.
    const latest = facts.reading ? await loadCustomerProfile(phone) : existingProfile;
    const reading = facts.reading
      ? mergeReading(latest?.reading ?? null, facts.reading, new Date().toISOString())
      : null;
    await upsertCustomerProfile(phone, {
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
    console.log(
      `[learning] Lead score for ${phone}: ${leadScore.quality} — ${leadScore.reason.slice(0, 80)}`
    );
  }
}

// ============================================================
// Marketing approval handler (SI / NO reply from operator)
// ============================================================
async function handleMarketingApproval(approved: boolean): Promise<boolean> {
  const { getPendingApprovalCampaign } = await import('@/lib/marketing/db');
  const campaign = await getPendingApprovalCampaign();
  if (!campaign) return false; // no pending campaign — not a marketing reply

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? `https://${process.env.VERCEL_URL}`;
  const approveUrl = `${appUrl}/api/marketing/approve`;

  await fetch(approveUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-internal-secret': process.env.CRON_SECRET ?? '',
    },
    body: JSON.stringify({ approved, campaign_id: campaign.id }),
  });

  return true; // consumed — skip normal Sol flow
}

// ============================================================
// Owner command handlers
// ============================================================
async function handleOwnerCommand(command: string, args: string, operatorPhone: string) {
  console.log(`[OWNER CMD] /${command} ${args}`);

  switch (command) {
    case 'status': {
      const stats = await getDashboardStats();
      const msg = [
        '📊 Estado de Oiikon Sol',
        `Total conversaciones: ${stats.total_conversations}`,
        `Activas: ${stats.active_conversations}`,
        `Escaladas: ${stats.escalated_conversations}`,
        `Cerradas: ${stats.closed_conversations}`,
        `Mensajes hoy: ${stats.messages_today}`,
      ].join('\n');
      await sendWhatsAppMessage(operatorPhone, msg);
      break;
    }

    case 'order': {
      // Supplier-ready text on demand (same text the supplier-order-message cron pushes).
      const { createServiceClient: svc } = await import('@/lib/supabase');
      const { buildSupplierOrderMessage } = await import('@/lib/supplier-order');
      const cols = 'order_number, customer_name, customer_phone, shipping_address, items, paid_at';
      const isNumber = /^ORD-[A-Z0-9-]+$/i.test(args);
      // Name search: letters, digits and spaces only, so nothing odd reaches the filter.
      const name = args.replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
      let q = svc().from('orders').select(cols).eq('payment_status', 'paid');
      if (isNumber) q = q.eq('order_number', args.toUpperCase());
      else if (args) q = q.ilike('customer_name', `%${name.split(' ').join('%')}%`);
      const { data, error } = await q.order('paid_at', { ascending: false, nullsFirst: false }).limit(6);
      let rows = data ?? [];
      // Near-miss spelling ("camilla" for "Camille"): retry with the first 4 letters of the name.
      if (!error && rows.length === 0 && args && !isNumber && name.split(' ')[0].length >= 4) {
        const { data: near } = await svc()
          .from('orders').select(cols).eq('payment_status', 'paid')
          .ilike('customer_name', `%${name.split(' ')[0].slice(0, 4)}%`)
          .order('paid_at', { ascending: false, nullsFirst: false }).limit(6);
        rows = near ?? [];
      }
      if (error || rows.length === 0 || (args && !isNumber && !name)) {
        await sendWhatsAppMessage(
          operatorPhone,
          args ? `❌ No encontré un pedido pagado para "${args}"` : '❌ No hay pedidos pagados.',
        );
        break;
      }
      // A name that matches several paid orders: list them so the owner picks one.
      if (args && !isNumber && rows.length > 1) {
        const list = rows.slice(0, 5).map(
          (r) => `/order ${r.order_number} — ${r.customer_name ?? ''} · ${String(r.paid_at ?? '').slice(0, 10)}`,
        );
        await sendWhatsAppMessage(
          operatorPhone,
          [`Hay ${rows.length > 5 ? 'más de 5' : rows.length} pedidos pagados para "${args}". Envíe uno:`, ...list].join('\n'),
        );
        break;
      }
      const row = rows[0];
      const text = buildSupplierOrderMessage(row as never);
      await sendWhatsAppMessage(operatorPhone, text ?? `⚠️ Al pedido ${row.order_number} le faltan datos (producto o dirección).`);
      break;
    }

    case 'bot': {
      const targetPhone = args.replace(/\D/g, '');
      const conv = await getConversationByPhone(targetPhone);

      if (!conv) {
        await sendWhatsAppMessage(operatorPhone, `❌ No encontré conversación con ${args}`);
        return;
      }

      if (!conv.escalated) {
        await sendWhatsAppMessage(operatorPhone, `ℹ️ ${args} ya está en modo AI.`);
        return;
      }

      await deescalateConversation(conv.id);
      await sendWhatsAppMessage(operatorPhone, `✅ ${args} devuelto a Sol (modo AI).`);
      // Web-channel rows have phone_number=null and aren't reachable via
      // WhatsApp. Only ping back via WhatsApp when there's a phone.
      if (conv.phone_number) {
        await sendWhatsAppMessage(
          conv.phone_number,
          'Hola, vuelve a estar con Sol 🌟 ¿En qué más le puedo ayudar?'
        );
      }
      break;
    }

    case 'teach': {
      const separator = args.indexOf('|');
      if (separator === -1) {
        await sendWhatsAppMessage(
          operatorPhone,
          '⚠️ Formato: /teach pregunta | respuesta\nEjemplo: /teach ¿Cuánto tarda el envío a Cuba? | El envío a Cuba tarda entre 2-4 semanas.'
        );
        return;
      }
      const question = args.slice(0, separator).trim();
      const answer = args.slice(separator + 1).trim();

      if (!question || !answer) {
        await sendWhatsAppMessage(operatorPhone, '⚠️ Tanto la pregunta como la respuesta son requeridas.');
        return;
      }

      const entry = await addKnowledgeEntry(question, answer);
      if (entry) {
        await sendWhatsAppMessage(operatorPhone, `✅ Sol aprendió:\nP: ${question}\nR: ${answer}`);
      } else {
        await sendWhatsAppMessage(operatorPhone, '❌ Error guardando la entrada. Intente de nuevo.');
      }
      break;
    }

    case 'broadcast': {
      await sendWhatsAppMessage(operatorPhone, '⚠️ Broadcast no implementado aún. Próximamente.');
      break;
    }

    case 'won': {
      // Operator confirms a conversation led to a sale. We stamp converted_at
      // and close the thread so it drops out of the active queue. The
      // customer never sees this — it's a private bookkeeping action.
      const conv = await getConversationByAnyPhone(args);
      if (!conv) {
        await sendWhatsAppMessage(operatorPhone, `❌ No encontré conversación con ${args}`);
        return;
      }
      if (conv.converted_at) {
        const whenIso = new Date(conv.converted_at).toLocaleDateString('es-CU');
        await sendWhatsAppMessage(
          operatorPhone,
          `ℹ️ ${args} ya estaba marcado como venta ganada (${whenIso}). No hice cambios.`
        );
        return;
      }
      await markConversationWon(conv.id);
      await sendWhatsAppMessage(
        operatorPhone,
        `✅ ${args} marcado como venta ganada. La conversación queda cerrada y aparece en el resumen semanal.`
      );
      break;
    }

    default:
      await sendWhatsAppMessage(operatorPhone, `❓ Comando desconocido: /${command}`);
  }
}

// ============================================================
// Product-image dispatch ([SEND_IMAGE:SKU] tag handler)
// ============================================================

// SKUs in the catalog can include dots and slashes (e.g. `L13SR48100BV3.0-1`),
// so accept `.` `/` in addition to `A-Z0-9_-`.
const IMAGE_TAG_REGEX = /\[SEND_IMAGE:\s*([A-Z0-9][A-Z0-9_\-./]*)\s*\]/gi;
const MAX_IMAGES_PER_REPLY = 3;
// Total image cap (across all SKUs) to avoid spamming the customer.
// 1 SKU → 2 images. 2 SKUs → 2 + 1 = 3. 3 SKUs → 1 each = 3.
const TOTAL_IMAGE_CAP_PER_REPLY = 4;
const IMAGES_PER_SKU_WHEN_SINGLE = 2;

/**
 * Strip `[SEND_IMAGE:SKU]` tags from Sol's reply and return the list of SKUs
 * (de-duplicated, capped at MAX_IMAGES_PER_REPLY, upper-cased).
 */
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

async function dispatchProductImages(
  parsed: import('@/lib/whatsapp').ParsedIncomingMessage,
  phone: string,
  skus: string[],
): Promise<string[]> {
  // Single SKU → up to 2 images (front + alt angle / use shot).
  // Multiple SKUs → 1 image each, capped at TOTAL_IMAGE_CAP_PER_REPLY.
  const perSku = skus.length === 1 ? IMAGES_PER_SKU_WHEN_SINGLE : 1;
  let sent = 0;
  const delivered: string[] = [];

  for (const sku of skus) {
    if (sent >= TOTAL_IMAGE_CAP_PER_REPLY) break;
    const remaining = TOTAL_IMAGE_CAP_PER_REPLY - sent;
    // Real photos (lib/sol-photos): a single product may send all of them (front, back, pallet).
    const want = Math.min(skus.length === 1 ? Math.max(perSku, realPhotosFor(sku, TOTAL_IMAGE_CAP_PER_REPLY).length) : perSku, remaining);

    try {
      const urls = await getSolPhotos(sku, want);
      if (urls.length === 0) {
        console.log(`[WEBHOOK] No image URLs for SKU ${sku} — skipping`);
        continue;
      }
      let skuSent = 0;
      for (const url of urls) {
        await sendImageForParsed(parsed, phone, url);
        sent++;
        skuSent++;
      }
      if (skuSent > 0) delivered.push(sku);
      console.log(`[WEBHOOK] Sent ${skuSent} image(s) for ${sku}`);
    } catch (err) {
      // If this SKU partially sent before the throw we still count it as
      // delivered — the customer received at least one image and re-sending
      // would feel spammy.
      console.warn(`[WEBHOOK] Failed to send image(s) for ${sku}:`, err);
    }
  }
  return delivered;
}
