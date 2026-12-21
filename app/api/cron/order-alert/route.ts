import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase';
import { sendWhatsAppMessageWithId } from '@/lib/whatsapp';
import {
  orderAlertLines,
  orderAlertSkipReason,
  ORDER_ALERT_MAX_AGE_MINUTES,
  ORDER_ALERT_MAX_PER_RUN,
  type OrderForAlert,
} from '@/lib/order-alert';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 60;

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp notice for a new paid order (every 2 minutes).
//
// Owner 2026-12-21: the store emails every new order; "can we arrange a
// WhatsApp text as well?". This cron reads the store's `orders` table (read
// only) and texts the owner once per paid, non-test order.
//
// Guards: CRON_SECRET bearer; kill switch ORDER_ALERT_ENABLED=false; `?dry=1`
// lists what it would send; only orders paid in the last 3 hours; each order is
// CLAIMED in `operator_order_alerts` (primary key = order id) before the send,
// so it can never be announced twice; at most 5 per run.
//
// Known limit: this is a free-form WhatsApp message, so Meta only delivers it
// if the owner wrote to the Oiikon line in the last 24 hours (same limit as
// the hand-off alerts). The store's email is unaffected.
// ─────────────────────────────────────────────────────────────────────────────

const OPERATOR_PHONE = process.env.OPERATOR_PHONE ?? '+15617024893';

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if ((process.env.ORDER_ALERT_ENABLED ?? 'true').toLowerCase() === 'false') {
    return NextResponse.json({ ok: false, disabled: true }, { status: 503 });
  }
  const dryRun = req.nextUrl.searchParams.get('dry') === '1';
  const now = new Date();
  const sb = createServiceClient();
  const since = new Date(now.getTime() - ORDER_ALERT_MAX_AGE_MINUTES * 60_000).toISOString();

  const { data: rows, error } = await sb
    .from('orders')
    .select('id, order_number, total, payment_status, payment_method, paid_at, is_test, is_ship_to_cuba, customer_name, items, shipping_address')
    .eq('payment_status', 'paid')
    .gte('paid_at', since)
    .order('paid_at', { ascending: true })
    .limit(50);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  const candidates = ((rows ?? []) as OrderForAlert[]).filter((o) => orderAlertSkipReason(o, now) === null);
  if (candidates.length === 0) return NextResponse.json({ ok: true, dryRun, candidates: 0 });

  const { data: done } = await sb
    .from('operator_order_alerts')
    .select('order_id')
    .in('order_id', candidates.map((o) => o.id));
  const already = new Set((done ?? []).map((r) => r.order_id as string));
  const due = candidates.filter((o) => !already.has(o.id)).slice(0, ORDER_ALERT_MAX_PER_RUN);

  const results: Array<{ order: string | null; result: string }> = [];
  for (const o of due) {
    if (dryRun) {
      results.push({ order: o.order_number, result: 'would send' });
      continue;
    }
    // Claim first: the primary key lets only one run announce this order.
    const { error: claimErr } = await sb.from('operator_order_alerts').insert({ order_id: o.id, status: 'sending' });
    if (claimErr) {
      results.push({ order: o.order_number, result: 'claimed by another run' });
      continue;
    }
    try {
      const wamid = await sendWhatsAppMessageWithId(OPERATOR_PHONE, orderAlertLines(o).join('\n'));
      await sb.from('operator_order_alerts').update({ status: 'sent', wamid: wamid ?? null }).eq('order_id', o.id);
      results.push({ order: o.order_number, result: 'sent' });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      await sb.from('operator_order_alerts').update({ status: 'failed', error: msg }).eq('order_id', o.id);
      console.error(`[order-alert] send failed | order=${o.order_number}: ${msg}`);
      results.push({ order: o.order_number, result: 'failed' });
    }
  }

  console.log(`[order-alert] candidates=${candidates.length} due=${due.length} dry=${dryRun} ${JSON.stringify(results)}`);
  return NextResponse.json({ ok: true, dryRun, candidates: candidates.length, due: due.length, results });
}
