// ============================================================
// Approved templates for owner alerts (owner 2026-12-21)
// ============================================================
// Sol's alerts to the owner (new paid order, customer waiting) are free-form
// WhatsApp messages, and Meta only delivers those within 24 hours of the
// owner's last message to the Oiikon line. On 2026-12-21 an order notice and
// the day before a hand-off alert were lost that way. Two UTILITY templates
// were submitted to Meta in the "Oiikon Help" WhatsApp account:
//
//   oiikon_pedido_nuevo      "Su tienda Oiikon recibió un pedido: {{1}}, total {{2}}. …"
//   oiikon_cliente_esperando "En su cuenta de Oiikon hay una conversación esperando su respuesta: {{1}}. …"
//
// When the webhook reports that an alert was rejected for the 24-hour window
// (131047), the matching template is sent instead — once per rejected alert.
// Until Meta approves a template, sending it fails and is only logged.

import { createServiceClient } from './supabase';

export const ORDER_TEMPLATE = (process.env.ORDER_ALERT_TEMPLATE ?? 'oiikon_pedido_nuevo').trim();
export const HANDOFF_TEMPLATE = (process.env.HANDOFF_ALERT_TEMPLATE ?? 'oiikon_cliente_esperando').trim();
export const OPERATOR_TEMPLATE_LANG = (process.env.OPERATOR_ALERT_TEMPLATE_LANG ?? 'es').trim() || 'es';

/** Kill switch: OPERATOR_TEMPLATES_ENABLED=false turns the fallback off. */
export function operatorTemplatesEnabled(): boolean {
  return (process.env.OPERATOR_TEMPLATES_ENABLED ?? 'true').toLowerCase() !== 'false';
}

/** Meta rejects template variables with line breaks, tabs or 5+ spaces in a row. Pure. */
export function templateParam(value: unknown, max = 120): string {
  const s = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return (s || '—').slice(0, max);
}

export function money(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : '—';
}

export interface TemplateChoice {
  template: string;
  params: string[];
}

/** Template + variables for a rejected ORDER notice. Pure. */
export function orderTemplate(order: { order_number: string | null; total: unknown }): TemplateChoice {
  return { template: ORDER_TEMPLATE, params: [templateParam(order.order_number ?? '(sin número)', 60), money(order.total)] };
}

/** Template + variable for a rejected HAND-OFF alert. Pure. */
export function handoffTemplate(customerPhone: string, reason?: string | null): TemplateChoice {
  const who = templateParam(customerPhone, 24);
  const why = reason ? templateParam(reason, 80) : '';
  return { template: HANDOFF_TEMPLATE, params: [why ? `${who}, ${why}` : who] };
}

/**
 * What to send for a rejected alert, looked up by the alert's WhatsApp id:
 * an order notice (operator_order_alerts) or a hand-off alert
 * (operator_alert_links). Null when the id is neither.
 */
export async function templateForRejectedAlert(alertWamid: string): Promise<TemplateChoice | null> {
  if (!alertWamid) return null;
  const sb = createServiceClient();
  const { data: oa } = await sb
    .from('operator_order_alerts')
    .select('order_id')
    .eq('wamid', alertWamid)
    .maybeSingle();
  if (oa?.order_id) {
    const { data: order } = await sb
      .from('orders')
      .select('order_number, total')
      .eq('id', oa.order_id as string)
      .maybeSingle();
    if (order) return orderTemplate(order as { order_number: string | null; total: unknown });
  }
  const { data: link } = await sb
    .from('operator_alert_links')
    .select('customer_phone')
    .eq('alert_wamid', alertWamid)
    .maybeSingle();
  if (link?.customer_phone) {
    const phone = link.customer_phone as string;
    const { data: conv } = await sb
      .from('conversations')
      .select('escalation_reason')
      .eq('phone_number', phone)
      .maybeSingle();
    return handoffTemplate(phone, (conv?.escalation_reason as string | null) ?? null);
  }
  return null;
}

export type TemplatePingResult = 'sent' | 'off' | 'unknown_alert' | 'duplicate' | 'error';

/**
 * Send the matching template for an alert Meta rejected. Claims the alert id
 * first (primary key), so a repeated failure webhook never sends twice.
 */
export async function sendTemplateForRejectedAlert(operatorPhone: string, alertWamid: string): Promise<TemplatePingResult> {
  if (!operatorTemplatesEnabled()) return 'off';
  const accessToken = process.env.META_WHATSAPP_ACCESS_TOKEN ?? process.env.WHATSAPP_ACCESS_TOKEN ?? '';
  const phoneNumberId = process.env.META_WHATSAPP_PHONE_NUMBER_ID ?? process.env.WHATSAPP_PHONE_NUMBER_ID ?? '';
  if (!accessToken || !phoneNumberId) return 'error';
  try {
    const choice = await templateForRejectedAlert(alertWamid);
    if (!choice) return 'unknown_alert';
    const sb = createServiceClient();
    const { error: claimErr } = await sb
      .from('operator_template_pings')
      .insert({ alert_wamid: alertWamid, template: choice.template });
    if (claimErr) return 'duplicate';
    try {
      const { sendMetaWhatsAppTemplate } = await import('./whatsapp-meta');
      await sendMetaWhatsAppTemplate(
        String(operatorPhone).replace(/\D/g, ''),
        choice.template,
        OPERATOR_TEMPLATE_LANG,
        choice.params,
        phoneNumberId,
        accessToken,
      );
      await sb.from('operator_template_pings').update({ result: 'sent' }).eq('alert_wamid', alertWamid);
      return 'sent';
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      await sb.from('operator_template_pings').update({ result: `error: ${msg}` }).eq('alert_wamid', alertWamid);
      console.warn('[operator-templates] template send failed:', msg);
      return 'error';
    }
  } catch (err) {
    console.warn('[operator-templates] failed:', err instanceof Error ? err.message : err);
    return 'error';
  }
}
