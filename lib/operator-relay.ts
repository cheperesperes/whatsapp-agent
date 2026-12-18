// ============================================================
// Operator reply relay (owner 2026-12-18)
// ============================================================
// After a hand-off, Sol stops answering and alerts the owner on WhatsApp.
// The owner couldn't reply from the phone: a message to Sol's number only
// returned the command list. Now each alert's WhatsApp message id is linked
// to its customer; when the owner swipes "Reply" on that alert and writes,
// the text is sent to the customer and saved in the conversation.
// No WhatsApp import here (lib/whatsapp.ts imports this file): the sender is
// passed in, which also keeps the logic testable.

import { createServiceClient, storeMessage, deescalateConversation, OPERATOR_REPLY_REASON } from './supabase';

/** Link an operator alert to the customer it is about. Never throws. */
export async function recordAlertLink(alertWamid: string | undefined, customerPhone: string): Promise<void> {
  if (!alertWamid || !customerPhone) return;
  try {
    const { error } = await createServiceClient()
      .from('operator_alert_links')
      .upsert({ alert_wamid: alertWamid, customer_phone: customerPhone }, { onConflict: 'alert_wamid' });
    if (error) console.warn('[operator-relay] recordAlertLink failed:', error.message);
  } catch (err) {
    console.warn('[operator-relay] recordAlertLink failed:', err instanceof Error ? err.message : err);
  }
}

/** The customer an operator alert is about, or null. */
export async function findAlertCustomer(alertWamid: string): Promise<string | null> {
  try {
    const { data } = await createServiceClient()
      .from('operator_alert_links')
      .select('customer_phone')
      .eq('alert_wamid', alertWamid)
      .maybeSingle();
    return (data?.customer_phone as string | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * Owner 2026-12-18: when a customer writes during a hand-off and nobody has
 * answered yet (no assistant/operator message since the hand-off), send ONE
 * short note. True only when no message was sent after the hand-off reply.
 */
export async function needsHandoffWaitNote(conversationId: string): Promise<boolean> {
  const sb = createServiceClient();
  const { data: h } = await sb
    .from('handoffs')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('resolved', false)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!h?.created_at) return false;
  const after = new Date(Date.parse(h.created_at as string) + 60_000).toISOString();
  const { data: later } = await sb
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('role', 'assistant')
    .gt('created_at', after)
    .limit(1);
  return !later || later.length === 0;
}

export type RelayStatus = 'not_alert' | 'duplicate' | 'sent' | 'window' | 'failed';

/** Meta rejects free-form messages 24 h after the customer's last message. */
export function isOutsideWindowError(message: string): boolean {
  return /131047|re-?engagement|24[ -]?hour/i.test(message);
}

export function relayConfirmation(status: RelayStatus, customerPhone: string, dashboardUrl: string): string | null {
  switch (status) {
    case 'sent':
      return `✅ Enviado a ${customerPhone}.`;
    case 'window':
      return `❌ No se pudo enviar a ${customerPhone}: pasaron más de 24 h desde su último mensaje y WhatsApp no deja escribirle hasta que vuelva a escribir.`;
    case 'failed':
      return `❌ No se pudo enviar a ${customerPhone}. Intente de nuevo o responda desde el panel: ${dashboardUrl}`;
    default:
      return null;
  }
}

export interface WaitingCustomer {
  phone: string;
  name: string | null;
  reason: string | null;
}

/**
 * Owner 2026-12-18: WhatsApp customers waiting for the owner — handed off
 * (not just operator-parked) and active in the last 24 h (WhatsApp only lets a
 * business write freely within 24 h of the customer's last message).
 */
export async function listWaitingCustomers(): Promise<WaitingCustomer[]> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data } = await createServiceClient()
    .from('conversations')
    .select('phone_number, customer_name, escalation_reason')
    .eq('escalated', true)
    .eq('channel', 'whatsapp')
    .not('phone_number', 'is', null)
    .gt('updated_at', since)
    .order('updated_at', { ascending: false })
    .limit(10);
  return (data ?? [])
    .filter((c) => (c.escalation_reason as string | null) !== OPERATOR_REPLY_REASON)
    .map((c) => ({
      phone: c.phone_number as string,
      name: (c.customer_name as string | null) ?? null,
      reason: (c.escalation_reason as string | null) ?? null,
    }));
}

/** Message to the owner when more than one customer is waiting. */
export function whichCustomerMessage(waiting: WaitingCustomer[]): string {
  const lines = waiting.slice(0, 5).map(
    (w) => `• ${w.phone}${w.name ? ` (${w.name})` : ''}${w.reason ? ` — ${w.reason.slice(0, 60)}` : ''}`
  );
  return [
    `Hay ${waiting.length} clientes esperando:`,
    ...lines,
    '',
    'Para saber a quién va su respuesta, mantenga presionado el mensaje 🚨 o 💬 de ese cliente → Responder, y escriba.',
  ].join('\n');
}

export async function relayOperatorReply(args: {
  contextId: string;
  operatorMessageId: string;
  text: string;
  send: (to: string, body: string) => Promise<void>;
}): Promise<{ status: RelayStatus; customerPhone: string | null }> {
  const sb = createServiceClient();
  const { data: link } = await sb
    .from('operator_alert_links')
    .select('customer_phone')
    .eq('alert_wamid', args.contextId)
    .maybeSingle();
  const customerPhone = (link?.customer_phone as string | undefined) ?? null;
  if (!customerPhone) return { status: 'not_alert', customerPhone: null };
  return sendOperatorTextToCustomer({ customerPhone, operatorMessageId: args.operatorMessageId, text: args.text, send: args.send });
}

/** Send the owner's text to a customer, save it, keep hand-off rules. */
export async function sendOperatorTextToCustomer(args: {
  customerPhone: string;
  operatorMessageId: string;
  text: string;
  send: (to: string, body: string) => Promise<void>;
}): Promise<{ status: RelayStatus; customerPhone: string | null }> {
  const sb = createServiceClient();
  const customerPhone = args.customerPhone;

  // Idempotency: a re-delivered webhook must not message the customer twice.
  const { error: dupErr } = await sb
    .from('operator_relays')
    .insert({ operator_message_id: args.operatorMessageId, customer_phone: customerPhone });
  if (dupErr) {
    if (/duplicate key|23505/i.test(dupErr.message)) return { status: 'duplicate', customerPhone };
    console.warn('[operator-relay] relay log insert failed (continuing):', dupErr.message);
  }

  try {
    await args.send(customerPhone, args.text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[operator-relay] send to ${customerPhone} failed: ${msg}`);
    return { status: isOutsideWindowError(msg) ? 'window' : 'failed', customerPhone };
  }

  // Save it in the conversation (shown like the dashboard's operator replies).
  try {
    const { data: conv } = await sb
      .from('conversations')
      .select('id, escalated, escalation_reason')
      .eq('phone_number', customerPhone)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (conv?.id) {
      await storeMessage(conv.id as string, 'assistant', args.text, false);
      // Same rule as the dashboard: a real hand-off stays with the owner (Sol
      // keeps quiet until "/bot"); an operator-parked chat goes back to Sol.
      if (conv.escalated && conv.escalation_reason === OPERATOR_REPLY_REASON) {
        await deescalateConversation(conv.id as string);
      }
    }
  } catch (err) {
    console.warn('[operator-relay] save after send failed (non-fatal):', err instanceof Error ? err.message : err);
  }
  return { status: 'sent', customerPhone };
}
