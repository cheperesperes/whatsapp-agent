// ============================================================
// Hand-off reminder — which open hand-offs still have nobody answering
// ============================================================
// Owner choice 2026-12-17: when Sol hands a chat to a person and nobody has
// answered after 30 minutes, remind the operator once (WhatsApp + email).
// Pure selection logic lives here so the smoke test can exercise it without a
// database; the cron route does the I/O.

export const REMINDER_AFTER_MIN = 30;
/** Older hand-offs are not reminded (keeps the first run from flooding). */
export const REMINDER_MAX_AGE_DAYS = 7;
/**
 * Sol's own hand-off reply (or the AI-failure fallback) is stored right AFTER
 * the hand-off row. Assistant messages inside this grace period are Sol's, not
 * the operator's.
 */
export const OWN_REPLY_GRACE_MS = 60_000;

export interface HandoffRow {
  id: string;
  conversation_id: string;
  reason: string;
  last_customer_message: string | null;
  created_at: string;
  reminded_at: string | null;
}

export interface ConversationInfo {
  escalated: boolean;
  is_test: boolean | null;
  phone_number: string | null;
  customer_name: string | null;
  channel: string | null;
}

export interface AssistantMsg {
  conversation_id: string;
  created_at: string;
  handoff_detected: boolean | null;
}

/**
 * Returns the hand-offs that need a reminder now.
 * `operatorReplyReason` is the sentinel the dashboard uses when the operator
 * already wrote to the customer (those are never reminded).
 */
export function pickHandoffsToRemind(
  handoffs: HandoffRow[],
  conversations: Map<string, ConversationInfo>,
  assistantMsgs: AssistantMsg[],
  now: Date,
  operatorReplyReason: string,
): HandoffRow[] {
  const nowMs = now.getTime();
  const minAgeMs = REMINDER_AFTER_MIN * 60_000;
  const maxAgeMs = REMINDER_MAX_AGE_DAYS * 24 * 60 * 60_000;
  return handoffs.filter((h) => {
    if (h.reminded_at) return false;
    if (h.reason === operatorReplyReason) return false;
    const created = Date.parse(h.created_at);
    if (!Number.isFinite(created)) return false;
    const age = nowMs - created;
    if (age < minAgeMs || age > maxAgeMs) return false;
    const conv = conversations.get(h.conversation_id);
    if (!conv || !conv.escalated || conv.is_test) return false;
    // Did a person answer? Any non-hand-off assistant message after the grace
    // period counts as the operator's reply (Sol is silent while escalated).
    const answered = assistantMsgs.some(
      (m) =>
        m.conversation_id === h.conversation_id &&
        !m.handoff_detected &&
        Date.parse(m.created_at) > created + OWN_REPLY_GRACE_MS,
    );
    return !answered;
  });
}

/** The reminder text (WhatsApp body; also the email lines). */
export function reminderLines(h: HandoffRow, conv: ConversationInfo, now: Date): string[] {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(h.created_at)) / 60_000));
  const who =
    conv.channel === 'web'
      ? `Chat web: ${conv.customer_name ?? 'sin nombre'}`
      : `De: ${conv.phone_number ?? 'sin teléfono'}${conv.customer_name ? ` (${conv.customer_name})` : ''}`;
  return [
    `⏰ RECORDATORIO: cliente esperando hace ${minutes} min`,
    who,
    `Razón: ${h.reason}`,
    `Último mensaje: "${(h.last_customer_message ?? '').slice(0, 300)}"`,
    '',
    'Nadie le ha respondido todavía. Responde desde el panel de Sol.',
  ];
}
