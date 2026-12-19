import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient, OPERATOR_REPLY_REASON } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/whatsapp';
import { emailOperatorAlert } from '@/lib/operator-alert';
import {
  pickHandoffsToRemind,
  reminderLines,
  REMINDER_MAX_AGE_DAYS,
  type AssistantMsg,
  type ConversationInfo,
  type HandoffRow,
} from '@/lib/handoff-reminder';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 60;

// ─────────────────────────────────────────────────────────────────────────────
// Hand-off reminder (every 10 minutes).
//
// Owner choice 2026-12-17: when Sol hands a chat to a person and nobody has
// answered after 30 minutes, remind the operator ONCE by WhatsApp and email
// (info@oiikon.com). Real case behind it: 2026-12-05 a WhatsApp buyer ready to
// pay with Google Pay was handed off and never answered.
//
// Guards: CRON_SECRET bearer; kill switch HANDOFF_REMINDER_ENABLED=false;
// `?dry=1` lists what it would send; only hand-offs 30 min – 7 days old; skips
// test chats, chats returned to Sol, operator-parked chats and chats where a
// person already replied; one reminder per hand-off (handoffs.reminded_at).
// ─────────────────────────────────────────────────────────────────────────────

const OPERATOR_PHONE = process.env.OPERATOR_PHONE ?? '+15617024893';
const MAX_PER_RUN = 10;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if ((process.env.HANDOFF_REMINDER_ENABLED ?? 'true').toLowerCase() === 'false') {
    return NextResponse.json({ ok: false, disabled: true }, { status: 503 });
  }
  const dryRun = req.nextUrl.searchParams.get('dry') === '1';
  const now = new Date();
  const sb = createServiceClient();

  const since = new Date(now.getTime() - REMINDER_MAX_AGE_DAYS * 24 * 60 * 60_000).toISOString();
  const { data: hrows, error: herr } = await sb
    .from('handoffs')
    .select('id, conversation_id, reason, last_customer_message, created_at, reminded_at')
    .eq('resolved', false)
    .is('reminded_at', null)
    .gte('created_at', since)
    .order('created_at', { ascending: true })
    .limit(100);
  if (herr) {
    return NextResponse.json({ ok: false, error: herr.message }, { status: 500 });
  }
  const handoffs = (hrows ?? []) as HandoffRow[];
  if (handoffs.length === 0) return NextResponse.json({ ok: true, dryRun, candidates: 0, sent: 0 });

  const convIds = [...new Set(handoffs.map((h) => h.conversation_id))];
  const [{ data: crows }, { data: mrows }] = await Promise.all([
    sb
      .from('conversations')
      .select('id, escalated, is_test, phone_number, customer_name, channel')
      .in('id', convIds),
    sb
      .from('messages')
      .select('conversation_id, created_at, handoff_detected')
      .in('conversation_id', convIds)
      .eq('role', 'assistant')
      .gte('created_at', since),
  ]);
  const conversations = new Map<string, ConversationInfo>();
  for (const c of crows ?? []) conversations.set(c.id as string, c as unknown as ConversationInfo);

  const due = pickHandoffsToRemind(
    handoffs,
    conversations,
    (mrows ?? []) as AssistantMsg[],
    now,
    OPERATOR_REPLY_REASON,
  ).slice(0, MAX_PER_RUN);

  const results: Array<{ handoff: string; whatsapp: string; email: boolean }> = [];
  for (const h of due) {
    const conv = conversations.get(h.conversation_id)!;
    const lines = reminderLines(h, conv, now);
    if (dryRun) {
      results.push({ handoff: h.id, whatsapp: 'dry-run', email: false });
      continue;
    }
    const email = await emailOperatorAlert(`Sol: recordatorio, cliente esperando`, lines);
    let whatsapp = 'sent';
    try {
      await sendWhatsAppMessage(OPERATOR_PHONE, lines.join('\n'));
    } catch (err) {
      whatsapp = `error: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`;
    }
    // Mark as reminded when at least one channel accepted it, so the reminder
    // is never repeated. (A later 131047 rejection of the WhatsApp copy is
    // covered by the email and the template ping.)
    if (email || whatsapp === 'sent') {
      await sb.from('handoffs').update({ reminded_at: now.toISOString() }).eq('id', h.id);
    }
    results.push({ handoff: h.id, whatsapp, email });
  }

  console.log(`[handoff-reminder] candidates=${handoffs.length} due=${due.length} dry=${dryRun}`);
  return NextResponse.json({ ok: true, dryRun, candidates: handoffs.length, due: due.length, results });
}
