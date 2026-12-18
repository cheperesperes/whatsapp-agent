// ============================================================
// Meta WhatsApp Cloud API helpers
// ============================================================
// Direct Graph API calls (send text/image, parse incoming, verify
// webhook signature). lib/whatsapp.ts wraps these with the public
// API the rest of the app uses.

import crypto from 'node:crypto';
import type { WhatsAppWebhookBody, WhatsAppMessage } from './types';

const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? 'v21.0';

// ── Outbound: send text ─────────────────────────────────────
export async function sendMetaWhatsAppMessage(
  to: string,
  body: string,
  phoneNumberId: string,
  accessToken: string,
): Promise<{ wamid?: string; waId?: string }> {
  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${phoneNumberId}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: to.replace(/^\+/, ''),
    type: 'text',
    text: { body },
  };
  const res = await fetch(url, {
    method: 'POST',
    // Never let Next.js reuse a stored answer for a send: inside GET routes (crons)
    // an identical POST was served from its data cache, so nothing reached WhatsApp.
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Meta WA send failed ${res.status}: ${err}`);
  }
  // Meta's answer names the message id and the WhatsApp account it resolved the
  // number to; callers that need to trace delivery can keep them.
  const data = (await res.json().catch(() => null)) as
    | { messages?: Array<{ id?: string }>; contacts?: Array<{ wa_id?: string }> }
    | null;
  return { wamid: data?.messages?.[0]?.id, waId: data?.contacts?.[0]?.wa_id };
}

// ── Outbound: send image ────────────────────────────────────
export async function sendMetaWhatsAppImage(
  to: string,
  mediaUrl: string,
  caption: string | undefined,
  phoneNumberId: string,
  accessToken: string,
): Promise<void> {
  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${phoneNumberId}/messages`;
  const image: { link: string; caption?: string } = { link: mediaUrl };
  if (caption?.trim()) image.caption = caption.trim();
  const payload = {
    messaging_product: 'whatsapp',
    to: to.replace(/^\+/, ''),
    type: 'image',
    image,
  };
  const res = await fetch(url, {
    method: 'POST',
    // Never let Next.js reuse a stored answer for a send: inside GET routes (crons)
    // an identical POST was served from its data cache, so nothing reached WhatsApp.
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Meta WA image send failed ${res.status}: ${err}`);
  }
}

// ── Outbound: send a Meta-approved template ─────────────────
// Required for business-initiated messages OUTSIDE the 24h customer-service
// window (e.g. a review request sent days after delivery). Free-form text
// would be rejected by WhatsApp policy there — only approved templates send.
export async function sendMetaWhatsAppTemplate(
  to: string,
  templateName: string,
  languageCode: string,
  bodyParams: string[],
  phoneNumberId: string,
  accessToken: string,
): Promise<{ wa_message_id?: string }> {
  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${phoneNumberId}/messages`;
  const components =
    bodyParams.length > 0
      ? [{ type: 'body', parameters: bodyParams.map((text) => ({ type: 'text', text })) }]
      : [];
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: to.replace(/^\+/, ''),
    type: 'template',
    template: { name: templateName, language: { code: languageCode }, components },
  };
  const res = await fetch(url, {
    method: 'POST',
    // Never let Next.js reuse a stored answer for a send: inside GET routes (crons)
    // an identical POST was served from its data cache, so nothing reached WhatsApp.
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    messages?: Array<{ id?: string }>;
  };
  if (!res.ok) {
    throw new Error(`Meta WA template send failed ${res.status}: ${JSON.stringify(data)}`);
  }
  return { wa_message_id: data?.messages?.[0]?.id };
}

// ── Inbound: parse webhook payload ──────────────────────────
/** Click-to-WhatsApp ad referral (present when the customer arrived from a
 *  Facebook/Instagram ad — Meta attaches it to the FIRST message only). */
export interface AdReferral {
  sourceUrl: string | null;   // the ad's destination URL (often the product page)
  sourceType: string | null;  // 'ad' | 'post' | ...
  sourceId: string | null;    // the FB ad/post id
  headline: string | null;    // ad headline text
  body: string | null;        // ad body text
  ctwaClid: string | null;    // click-to-WhatsApp click id (attribution key)
}

export interface ParsedMetaIncoming {
  senderPhone: string;
  senderName: string | null;
  messageText: string;
  messageType: string;
  messageId: string;
  timestamp: number;
  /** The Meta phone-number ID that received this message — used to route replies back through the same sender. */
  recipientPhoneNumberId: string;
  /** Set only when the message carries a click-to-WhatsApp ad referral. */
  referral: AdReferral | null;
  /** Additional TEXT messages from the SAME sender batched into this webhook
   * delivery (value.messages[1..]) — a double-text is one thought; the caller
   * joins them into a single turn instead of silently dropping them. */
  extraTexts: string[];
  /** Batched messages we could NOT fold in (different sender or non-text).
   * Rare; surfaced so a recurring pattern shows up in logs. */
  droppedBatchMessages: number;
  /** WhatsApp id of the message this one replies to (swipe → Reply), if any. */
  contextId: string | null;
}

export function parseMetaIncomingMessage(body: unknown): ParsedMetaIncoming | null {
  try {
    const payload = body as WhatsAppWebhookBody;
    if (payload?.object !== 'whatsapp_business_account') return null;
    const value = payload.entry?.[0]?.changes?.[0]?.value;
    if (!value?.messages?.length) return null;

    const msg = value.messages[0] as WhatsAppMessage;
    const contact = value.contacts?.[0];
    const profileName = contact?.profile?.name ?? null;
    const senderPhone = msg.from.startsWith('+') ? msg.from : `+${msg.from}`;

    // Extract text from text or interactive messages; other types fall through with empty text
    const messageText =
      msg.type === 'text' ? msg.text?.body ?? '' : '';

    // Meta can batch several messages into ONE delivery. Fold extra TEXT
    // messages from the same sender into this turn; count anything else.
    const extraTexts: string[] = [];
    let droppedBatchMessages = 0;
    for (const raw of value.messages.slice(1)) {
      const extra = raw as WhatsAppMessage;
      if (extra.from === msg.from && extra.type === 'text' && extra.text?.body) {
        extraTexts.push(extra.text.body);
      } else {
        droppedBatchMessages++;
      }
    }

    // Click-to-WhatsApp ad referral — Meta attaches `referral` to the first
    // message when the customer tapped a FB/IG ad. Carries the product/ad URL.
    const rawRef = (msg as { referral?: Record<string, unknown> }).referral;
    const referral = rawRef
      ? {
          sourceUrl: (rawRef.source_url as string) ?? null,
          sourceType: (rawRef.source_type as string) ?? null,
          sourceId: (rawRef.source_id as string) ?? null,
          headline: (rawRef.headline as string) ?? null,
          body: (rawRef.body as string) ?? null,
          ctwaClid: (rawRef.ctwa_clid as string) ?? null,
        }
      : null;

    return {
      senderPhone,
      senderName: profileName,
      messageText,
      messageType: msg.type,
      messageId: msg.id,
      timestamp: Number(msg.timestamp),
      recipientPhoneNumberId: value.metadata.phone_number_id,
      referral,
      extraTexts,
      droppedBatchMessages,
      contextId: msg.context?.id ?? null,
    };
  } catch {
    return null;
  }
}

// Quick payload-shape detector for Meta's `whatsapp_business_account` JSON.
export function isMetaWebhookPayload(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { object?: string }).object === 'whatsapp_business_account'
  );
}

// ── Webhook signature verification ──────────────────────────
// Meta signs POSTs with HMAC-SHA256 of the raw body using the App Secret,
// in the `X-Hub-Signature-256: sha256=<hex>` header.
export function verifyMetaSignature(
  appSecret: string,
  signatureHeader: string | null,
  rawBody: string,
): boolean {
  if (!signatureHeader) return false;
  const expected = signatureHeader.startsWith('sha256=')
    ? signatureHeader.slice('sha256='.length)
    : signatureHeader;
  const computed = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody, 'utf8')
    .digest('hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(
    Buffer.from(computed, 'hex'),
    Buffer.from(expected, 'hex'),
  );
}
