// ============================================================
// Operator alerts that never get lost
// ============================================================
// Why: Sol's WhatsApp alerts to the operator (hand-offs, escalated-chat
// messages, digests) are free-form messages. WhatsApp only delivers those
// within 24 hours of the operator's last message to the Oiikon line. Outside
// that window Meta accepts the send and then reports it FAILED with error
// 131047 ("Re-engagement message") — observed on 2026-12-15/16/17, so
// hand-offs could reach nobody. Two fixes live here:
//
//   1. EMAIL BACKUP — every hand-off / escalated-message / reminder alert is
//      also emailed to OPERATOR_ALERT_EMAIL (default info@oiikon.com, owner
//      choice 2026-12-17). The 131047 failure arrives later on the webhook, so
//      we cannot "email only if WhatsApp failed" — we always email.
//   2. TEMPLATE FALLBACK — when the webhook reports a 131047 failure for the
//      operator number, send ONE Meta-approved template that tells the
//      operator to open the panel. Off until OPERATOR_ALERT_TEMPLATE names an
//      APPROVED template (needs a payment method on the WhatsApp account).
//
// Never throws: alerts are best-effort side effects of customer handling.

import { sendEmail } from './email';

export const OPERATOR_ALERT_EMAIL =
  (process.env.OPERATOR_ALERT_EMAIL ?? 'info@oiikon.com').trim();

export const SOL_DASHBOARD_URL = (
  process.env.SOL_DASHBOARD_URL ?? 'https://whatsapp-agent-ebon-nine.vercel.app/dashboard'
).replace(/\/+$/, '');

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Email kill switch: OPERATOR_ALERT_EMAIL_ENABLED=false turns the backup off. */
export function operatorEmailEnabled(): boolean {
  return (process.env.OPERATOR_ALERT_EMAIL_ENABLED ?? 'true').toLowerCase() !== 'false';
}

/**
 * Email an operator alert. `lines` is the same plain text the WhatsApp alert
 * carries, one entry per line. Returns true only when Resend accepted it.
 */
export async function emailOperatorAlert(subject: string, lines: string[]): Promise<boolean> {
  if (!operatorEmailEnabled()) return false;
  const text = [...lines, '', `Panel de Sol: ${SOL_DASHBOARD_URL}`].join('\n');
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">' +
    lines.map((l) => (l ? `<p style="margin:0 0 8px">${escapeHtml(l)}</p>` : '<br>')).join('') +
    `<p style="margin:16px 0 0"><a href="${SOL_DASHBOARD_URL}">Abrir el panel de Sol</a></p>` +
    '</div>';
  try {
    const res = await sendEmail({ to: OPERATOR_ALERT_EMAIL, subject, html, text });
    if (!res.ok) {
      console.warn(`[operator-alert] email not sent (${res.configured ? 'error' : 'not configured'}): ${res.error}`);
    }
    return res.ok;
  } catch (err) {
    console.warn('[operator-alert] email threw:', err);
    return false;
  }
}

// ── Template fallback for the 24-hour window ────────────────────────────────

/** Meta error code for a free-form message sent outside the 24h window. */
export const REENGAGEMENT_ERROR_CODE = 131047;

const TEMPLATE_THROTTLE_MS = 30 * 60_000;
let lastTemplateSentAt = 0; // best-effort per lambda instance

export function digitsOnly(phone: string | null | undefined): string {
  return String(phone ?? '').replace(/\D/g, '');
}

/**
 * True when a webhook status event is a 24h-window failure of a message to
 * the operator. Pure — exported for the smoke test.
 */
export function isOperatorWindowFailure(
  status: { status?: string; recipient_id?: string; errors?: Array<{ code?: number }> } | null | undefined,
  operatorPhone: string,
): boolean {
  if (!status || status.status !== 'failed') return false;
  if (digitsOnly(status.recipient_id) !== digitsOnly(operatorPhone)) return false;
  return (status.errors ?? []).some((e) => Number(e?.code) === REENGAGEMENT_ERROR_CODE);
}

/**
 * Send the approved operator-ping template, at most once per 30 minutes.
 * No-op unless OPERATOR_ALERT_TEMPLATE is set. The template is expected to
 * have ONE body variable ({{1}}) that receives a short Spanish line.
 */
export async function sendOperatorTemplatePing(operatorPhone: string): Promise<'sent' | 'off' | 'throttled' | 'error'> {
  const template = (process.env.OPERATOR_ALERT_TEMPLATE ?? '').trim();
  if (!template) return 'off';
  const now = Date.now();
  if (now - lastTemplateSentAt < TEMPLATE_THROTTLE_MS) return 'throttled';
  const accessToken =
    process.env.META_WHATSAPP_ACCESS_TOKEN ?? process.env.WHATSAPP_ACCESS_TOKEN ?? '';
  const phoneNumberId =
    process.env.META_WHATSAPP_PHONE_NUMBER_ID ?? process.env.WHATSAPP_PHONE_NUMBER_ID ?? '';
  if (!accessToken || !phoneNumberId) return 'error';
  try {
    const { sendMetaWhatsAppTemplate } = await import('./whatsapp-meta');
    await sendMetaWhatsAppTemplate(
      digitsOnly(operatorPhone),
      template,
      (process.env.OPERATOR_ALERT_TEMPLATE_LANG ?? 'es').trim() || 'es',
      ['Hay clientes esperando respuesta en el panel de Sol'],
      phoneNumberId,
      accessToken,
    );
    lastTemplateSentAt = now;
    return 'sent';
  } catch (err) {
    console.warn('[operator-alert] template ping failed:', err);
    return 'error';
  }
}
