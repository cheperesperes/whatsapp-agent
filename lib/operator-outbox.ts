// ============================================================
// Operator outbox (owner 2026-12-20)
// ============================================================
// The owner wanted to answer a WhatsApp customer without a computer. A reply
// is added as a row in `operator_outbox`; the cron sends it and records the
// result. Pure rules live here so they can be tested without network or DB.

export const OUTBOX_MAX_BODY_CHARS = 1500;
/** A row older than this is never sent: a late surprise message is worse than none. */
export const OUTBOX_MAX_AGE_MINUTES = 30;
export const OUTBOX_MAX_PER_RUN = 5;

export interface OutboxRow {
  id: string;
  conversation_id: string;
  body: string;
  created_at: string;
}

export interface OutboxConversation {
  id: string;
  phone_number: string | null;
  channel: string | null;
  opted_out: boolean | null;
  escalated: boolean | null;
  escalation_reason: string | null;
}

/**
 * Why a row must NOT be sent, or null when it may go out. The reason is saved
 * in `operator_outbox.error` so the sender can read what happened.
 */
export function outboxSkipReason(
  row: OutboxRow,
  conv: OutboxConversation | null | undefined,
  now: Date,
): string | null {
  const text = (row.body ?? '').trim();
  if (!text) return 'empty text';
  if (text.length > OUTBOX_MAX_BODY_CHARS) return `text exceeds ${OUTBOX_MAX_BODY_CHARS} chars`;
  const ageMin = (now.getTime() - Date.parse(row.created_at)) / 60_000;
  if (!Number.isFinite(ageMin)) return 'invalid created_at';
  if (ageMin > OUTBOX_MAX_AGE_MINUTES) return `expired: older than ${OUTBOX_MAX_AGE_MINUTES} minutes`;
  if (!conv) return 'conversation not found';
  if (conv.channel !== 'whatsapp') return 'not a WhatsApp conversation';
  if (!conv.phone_number) return 'conversation has no phone number';
  if (conv.opted_out) return 'customer opted out';
  return null;
}

/**
 * Same rule as the dashboard reply (app/api/conversations/[id]/send): after a
 * one-off operator text the chat goes back to Sol, unless a person really took
 * the chat over (escalated with any reason other than the operator-reply one).
 */
export function shouldReturnToSol(conv: OutboxConversation, operatorReplyReason: string): boolean {
  return Boolean(conv.escalated) && conv.escalation_reason === operatorReplyReason;
}
