import { NextRequest, NextResponse } from 'next/server';
import {
  createServiceClient,
  storeMessage,
  deescalateConversation,
  OPERATOR_REPLY_REASON,
} from '@/lib/supabase';
import { sendMessage } from '@/lib/whatsapp';
import {
  outboxSkipReason,
  shouldReturnToSol,
  OUTBOX_MAX_PER_RUN,
  type OutboxConversation,
  type OutboxRow,
} from '@/lib/operator-outbox';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 60;

// ─────────────────────────────────────────────────────────────────────────────
// Operator outbox (every minute).
//
// Owner 2026-12-20: "how can we automate the reply without using a computer?"
// A reply for a WhatsApp customer is added as a row in `operator_outbox`; this
// cron sends it and records `sent` or `failed` with the reason.
//
// Guards: CRON_SECRET bearer; kill switch OPERATOR_OUTBOX_ENABLED=false;
// `?dry=1` lists what it would send; each row is CLAIMED (pending → sending)
// before the send, so two overlapping runs can never send the same text twice
// and a crash after the send never repeats it; rows older than 30 minutes are
// marked failed instead of sent late; at most 5 per run.
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if ((process.env.OPERATOR_OUTBOX_ENABLED ?? 'true').toLowerCase() === 'false') {
    return NextResponse.json({ ok: false, disabled: true }, { status: 503 });
  }
  const dryRun = req.nextUrl.searchParams.get('dry') === '1';
  const now = new Date();
  const sb = createServiceClient();

  const { data: rows, error } = await sb
    .from('operator_outbox')
    .select('id, conversation_id, body, created_at')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(OUTBOX_MAX_PER_RUN);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  const pending = (rows ?? []) as OutboxRow[];
  if (pending.length === 0) return NextResponse.json({ ok: true, dryRun, pending: 0 });

  const convIds = [...new Set(pending.map((r) => r.conversation_id))];
  const { data: crows } = await sb
    .from('conversations')
    .select('id, phone_number, channel, opted_out, escalated, escalation_reason')
    .in('id', convIds);
  const convs = new Map<string, OutboxConversation>();
  for (const c of crows ?? []) convs.set(c.id as string, c as unknown as OutboxConversation);

  const results: Array<{ id: string; result: string }> = [];
  for (const row of pending) {
    const conv = convs.get(row.conversation_id);
    const skip = outboxSkipReason(row, conv, now);
    if (dryRun) {
      results.push({ id: row.id, result: skip ? `would fail: ${skip}` : 'would send' });
      continue;
    }
    // Claim first: only the run that flips pending → sending may send.
    const { data: claimed } = await sb
      .from('operator_outbox')
      .update({ status: 'sending' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id');
    if (!claimed || claimed.length === 0) {
      results.push({ id: row.id, result: 'claimed by another run' });
      continue;
    }
    if (skip || !conv) {
      await sb.from('operator_outbox').update({ status: 'failed', error: skip ?? 'conversation not found' }).eq('id', row.id);
      results.push({ id: row.id, result: `failed: ${skip}` });
      continue;
    }
    const text = row.body.trim();
    try {
      await sendMessage(conv.phone_number as string, text, 'whatsapp');
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      await sb.from('operator_outbox').update({ status: 'failed', error: msg }).eq('id', row.id);
      console.error(`[operator-outbox] send failed | row=${row.id}: ${msg}`);
      results.push({ id: row.id, result: 'failed: send error' });
      continue;
    }
    await sb
      .from('operator_outbox')
      .update({ status: 'sent', sent_at: new Date().toISOString(), error: null })
      .eq('id', row.id);
    // After the message has left, nothing below may make it go out again.
    try {
      await storeMessage(row.conversation_id, 'assistant', text, false);
      if (shouldReturnToSol(conv, OPERATOR_REPLY_REASON)) await deescalateConversation(row.conversation_id);
    } catch (e) {
      console.error('[operator-outbox] persist-after-send failed (non-fatal):', e instanceof Error ? e.message : e);
    }
    results.push({ id: row.id, result: 'sent' });
  }

  console.log(`[operator-outbox] pending=${pending.length} dry=${dryRun} ${JSON.stringify(results)}`);
  return NextResponse.json({ ok: true, dryRun, pending: pending.length, results });
}
