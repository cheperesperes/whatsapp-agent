// ============================================================
// Back-in-stock waitlist — [RESTOCK_ALERT: SKU] tag
// ============================================================
// Sol offers "le avisamos cuando regrese" on out-of-stock products. When the
// customer accepts, Sol emits `[RESTOCK_ALERT: SKU]` in the reply; the webhook
// (WhatsApp) and the chat route (web) strip the tag and record the interest in
// `restock_interest`. The inventory-sync cron (every 10 min) watches for the
// product coming BACK in stock and messages the OPERATOR the waiting list —
// never the customers directly (WhatsApp's 24h-window/template rules make
// automated outbound unsafe; a human reply from the operator is always safe).

import { createServiceClient } from '@/lib/supabase';

// Same SKU charset as [SEND_IMAGE:SKU] so the model needs only one convention.
const RESTOCK_TAG_REGEX = /\[RESTOCK_ALERT:\s*([A-Z0-9][A-Z0-9_\-./]*)\s*\]/gi;
const MAX_RESTOCK_SKUS_PER_REPLY = 3;

export function extractRestockTags(message: string): { text: string; skus: string[] } {
  const seen = new Set<string>();
  const skus: string[] = [];
  for (const match of message.matchAll(RESTOCK_TAG_REGEX)) {
    const sku = match[1].toUpperCase();
    if (!seen.has(sku)) {
      seen.add(sku);
      skus.push(sku);
      if (skus.length >= MAX_RESTOCK_SKUS_PER_REPLY) break;
    }
  }
  const text = message.replace(RESTOCK_TAG_REGEX, '').replace(/[ \t]+\n/g, '\n').trim();
  return { text, skus };
}

export interface RestockInterestInput {
  skus: string[];
  channel: 'whatsapp' | 'web';
  conversationId: string;
  // WhatsApp: the customer's phone. Web: the synthetic `web::sessionId`
  // identifier (joins to web_leads if they later leave an email).
  contact: string;
  // Only record SKUs that really exist in the agent catalog — a hallucinated
  // SKU must not create a phantom waitlist entry.
  validSkus?: Set<string>;
}

export async function recordRestockInterest(input: RestockInterestInput): Promise<number> {
  const skus = input.validSkus
    ? input.skus.filter((s) => input.validSkus!.has(s.toUpperCase()))
    : input.skus;
  if (skus.length === 0) return 0;

  const supabase = createServiceClient();
  const rows = skus.map((sku) => ({
    sku: sku.toUpperCase(),
    channel: input.channel,
    conversation_id: input.conversationId,
    contact: input.contact,
  }));
  // One waitlist entry per (conversation, sku): re-asking in the same thread
  // must not duplicate. `ignoreDuplicates` makes the repeat a silent no-op.
  const { error } = await supabase
    .from('restock_interest')
    .upsert(rows, { onConflict: 'conversation_id,sku', ignoreDuplicates: true });
  if (error) {
    console.warn('[restock] interest insert failed:', error.message);
    return 0;
  }
  return rows.length;
}
