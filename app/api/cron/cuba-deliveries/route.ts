import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { createServiceClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/whatsapp';
import { emailOperatorAlert } from '@/lib/operator-alert';
import { pendingDeliveries, digestLines, bucketOf, tripGroups, type CubaOrderRow } from '@/lib/cuba-deliveries';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 60;

// ─────────────────────────────────────────────────────────────────────────────
// Tienda Cuba delivery deadlines (once a day, morning in Cuba).
//
// Owner 2026-12-19: track every paid Cuba order so the promised delivery date
// is not missed, warn the day before and when it passes, and suggest which
// pending deliveries can go in the same trip. Sent by email (info@oiikon.com)
// AND WhatsApp to the operator ("a and B"). Nothing is sent when no delivery
// is pending.
//
// Guards: CRON_SECRET bearer (a signed-in dashboard user may only run `?dry=1`); kill switch CUBA_DELIVERY_ALERTS_ENABLED=false;
// `?dry=1` returns the message without sending it. Read-only on the database.
// ─────────────────────────────────────────────────────────────────────────────

const OPERATOR_PHONE = process.env.OPERATOR_PHONE ?? '+15617024893';

// A signed-in dashboard user may run the DRY RUN (preview, sends nothing); sending needs the cron secret.
async function dashboardUser(req: NextRequest): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return false;
  const sb = createServerClient(url, anon, { cookies: { getAll: () => req.cookies.getAll(), setAll: () => {} } });
  const { data: { user } } = await sb.auth.getUser();
  return !!user;
}

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const dryRun = req.nextUrl.searchParams.get('dry') === '1';
  const bySecret = !secret || req.headers.get('authorization') === `Bearer ${secret}`;
  if (!bySecret && !(dryRun && (await dashboardUser(req)))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const enabled = (process.env.CUBA_DELIVERY_ALERTS_ENABLED ?? 'true').toLowerCase() !== 'false';

  const sb = createServiceClient();
  const { data, error } = await sb
    .from('orders')
    .select('order_number, status, payment_status, paid_at, created_at, is_test, customer_name, customer_phone, shipping_address, order_data, items')
    .eq('is_ship_to_cuba', true)
    .eq('shipping_toggle', 'cuba')
    .eq('payment_status', 'paid')
    .not('status', 'in', '(delivered,cancelled,refunded)')
    .order('created_at', { ascending: true })
    .limit(200);
  if (error) {
    console.error('[cuba-deliveries] orders read failed:', error.message);
    return NextResponse.json({ ok: false, error: 'orders_read_failed' }, { status: 500 });
  }

  const now = new Date();
  const pending = pendingDeliveries((data ?? []) as CubaOrderRow[], now);
  const lines = digestLines(pending);
  const summary = {
    pending: pending.length,
    late: pending.filter((p) => bucketOf(p) === 'late').length,
    due24h: pending.filter((p) => bucketOf(p) === 'due24h').length,
    trips: tripGroups(pending).length,
  };
  if (lines.length === 0) return NextResponse.json({ ok: true, dryRun, ...summary, sent: false });
  if (dryRun || !enabled) {
    return NextResponse.json({ ok: true, dryRun: true, enabled, ...summary, message: lines.join('\n') });
  }

  const subject =
    summary.late > 0
      ? `Tienda Cuba: ${summary.late} entrega(s) atrasada(s)`
      : summary.due24h > 0
        ? `Tienda Cuba: ${summary.due24h} entrega(s) vencen en 24 h`
        : `Tienda Cuba: ${summary.pending} entrega(s) pendiente(s)`;
  const email = await emailOperatorAlert(subject, lines);
  let whatsapp = 'sent';
  try {
    await sendWhatsAppMessage(OPERATOR_PHONE, lines.join('\n'));
  } catch (err) {
    whatsapp = `error: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`;
  }
  console.log(`[cuba-deliveries] pending=${summary.pending} late=${summary.late} due24h=${summary.due24h} email=${email} whatsapp=${whatsapp}`);
  return NextResponse.json({ ok: true, dryRun: false, ...summary, email, whatsapp });
}
