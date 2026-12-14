// ─────────────────────────────────────────────────────────────────────────────
// Marketing publisher — publishes the weekly plan's posts to Facebook/Instagram.
//
//   (default)      every day 15:00 UTC (10 AM ET): each campaign whose date has
//                  arrived goes out through the same publish path as the
//                  dashboard button (/api/marketing/approve). A post whose
//                  product is no longer in stock is NOT published: it is marked
//                  'expired' with the reason.
//   ?mode=notify   Sunday, after the week is generated: one WhatsApp to the
//                  operator with the number of posts scheduled and the link.
//
// FULLY AUTOMATIC (owner decision 2026-12-14: "no human interaction, even with
// posting in Facebook"): posts still land as `pending_approval` so the whole
// week stays visible and editable at /dashboard/marketing/semana, but on each
// post's date this cron AUTO-APPROVES it and publishes — no approval click
// needed. Rejecting or editing a post in the dashboard BEFORE its date still
// works and is respected (a 'rejected' post is never auto-approved).
// Kill switch: set MARKETING_AUTO_PUBLISH=false to restore approval-required
// mode (then only owner-approved posts publish, as before).
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { createServiceClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/whatsapp';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 300;

const OPERATOR_PHONE = process.env.OPERATOR_PHONE ?? '+15617024893';
const MAX_PER_RUN = 2; // each publish can take up to ~2 min

// Hands-off mode (default ON — owner 2026-12-14). false restores approval-required.
const AUTO_PUBLISH = (process.env.MARKETING_AUTO_PUBLISH ?? 'true').toLowerCase() !== 'false';

async function isAuthorized(req: NextRequest): Promise<boolean> {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) return true;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (url && anon) {
    const sb = createServerClient(url, anon, { cookies: { getAll: () => req.cookies.getAll(), setAll: () => {} } });
    const { data: { user } } = await sb.auth.getUser();
    if (user) return true;
  }
  if (!secret && process.env.VERCEL_ENV !== 'production') return true;
  return false;
}

// The owner's calendar day (Eastern), so a post dated Monday goes out on his Monday.
const todayET = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

export async function GET(req: NextRequest): Promise<Response> {
  if (!(await isAuthorized(req))) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  const sb = createServiceClient();
  const origin = req.nextUrl.origin;
  const today = todayET();

  if (req.nextUrl.searchParams.get('mode') === 'notify') {
    const { data: pending } = await sb
      .from('marketing_campaigns')
      .select('id')
      .eq('status', 'pending_approval')
      .gte('date', today);
    const n = pending?.length ?? 0;
    if (n === 0) return NextResponse.json({ ok: true, mode: 'notify', pending: 0, sent: false });
    let sent = true;
    const notifyText = AUTO_PUBLISH
      ? `🗓️ *Plan de la semana listo*\n${n} publicaciones programadas — se publican SOLAS, cada una en su fecha a las 10 AM ET.\nNo tienes que hacer nada. Si quieres cambiar o quitar alguna, hazlo antes de su fecha aquí: ${origin}/dashboard/marketing/semana`
      : `🗓️ *Plan de la semana listo*\n${n} publicaciones esperan tu aprobación.\nRevísalas aquí (5 min): ${origin}/dashboard/marketing/semana\n\nNada se publica sin tu aprobación.`;
    try {
      await sendWhatsAppMessage(OPERATOR_PHONE, notifyText);
    } catch (e) {
      sent = false;
      console.warn('[marketing-publish] notify failed:', e instanceof Error ? e.message : e);
    }
    return NextResponse.json({ ok: true, mode: 'notify', pending: n, sent });
  }

  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: 'CRON_SECRET not set' }, { status: 500 });

  // Hands-off mode: a post whose date has arrived no longer waits for the
  // owner's click — promote it to 'approved' here and publish it below.
  // Only 'pending_approval' is promoted: a post the owner REJECTED stays
  // rejected, and edits made before the date ride along into the publish.
  //
  // ACCURACY GATE (fail closed — owner: "we need to make sure what we post is
  // accurate"): a post the generation-time compliance check flagged
  // (error_message = "⚠️ Revisión recomendada: …") is NOT auto-approved. With
  // a human reviewer that note was enough; with nobody reading it, a flagged
  // post is skipped and the operator told why. Approving it by hand in the
  // dashboard still publishes it (a human saw it).
  let autoApproved = 0;
  const skippedThisRun: string[] = [];
  if (AUTO_PUBLISH) {
    const { data: flagged } = await sb
      .from('marketing_campaigns')
      .update({ status: 'expired', error_message: 'No publicada (auto): la revisión de contenido la marcó y nadie la aprobó a mano. Vuelve a generarla o apruébala en el panel.' })
      .eq('status', 'pending_approval')
      .not('error_message', 'is', null)
      .lte('date', today)
      .select('id, date, product_sku');
    for (const f of flagged ?? []) skippedThisRun.push(`${f.date} ${f.product_sku ?? ''} — marcada por la revisión de contenido`);

    const { data: promoted, error: promoteErr } = await sb
      .from('marketing_campaigns')
      .update({ status: 'approved' })
      .eq('status', 'pending_approval')
      .is('error_message', null)
      .lte('date', today)
      .select('id');
    if (promoteErr) console.warn('[marketing-publish] auto-approve failed:', promoteErr.message);
    autoApproved = promoted?.length ?? 0;
  }

  const { data: due, error } = await sb
    .from('marketing_campaigns')
    .select('id, date, product_sku, language')
    .eq('status', 'approved')
    .lte('date', today)
    .order('date', { ascending: true })
    .limit(MAX_PER_RUN);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  const results: Array<{ id: string; date: string; action: string }> = [];
  for (const c of due ?? []) {
    // Only promote what can be sold today.
    if (c.product_sku) {
      const { data: p } = await sb
        .from('agent_product_catalog')
        .select('in_stock')
        .eq('sku', c.product_sku)
        .maybeSingle();
      if (p && p.in_stock === false) {
        await sb.from('marketing_campaigns')
          .update({ status: 'expired', error_message: `No publicada: ${c.product_sku} está agotado el día de la publicación.` })
          .eq('id', c.id).eq('status', 'approved');
        results.push({ id: c.id, date: c.date, action: 'expired:out_of_stock' });
        skippedThisRun.push(`${c.date} ${c.product_sku} — agotado`);
        continue;
      }

      // PRICE ACCURACY (fail closed): the post's text was written days ago with
      // the storefront price of that moment. If it quotes dollar amounts and
      // NONE of them matches today's live storefront price (net or anchor),
      // the price drifted — do not publish a wrong price; skip + tell the
      // operator. A post with no $ amounts (educational) always passes.
      const [{ data: mc }, { data: live }] = await Promise.all([
        sb.from('marketing_content').select('facebook_post, instagram_caption').eq('campaign_id', c.id).maybeSingle(),
        sb.from('products').select('sell_price, discount_percentage').eq('sku', c.product_sku).maybeSingle(),
      ]);
      const text = `${mc?.facebook_post ?? ''}\n${mc?.instagram_caption ?? ''}`;
      const quoted = [...text.matchAll(/\$\s?([\d.,]*\d)/g)]
        .map((m) => Number(m[1].replace(/,/g, '')))
        .filter((n) => Number.isFinite(n) && n >= 20); // ignore tiny figures ($0 impuestos, $5 off…)
      if (quoted.length > 0 && live && Number(live.sell_price ?? 0) > 0) {
        const anchor = Number(live.sell_price);
        const net = Math.round(anchor * (1 - Number(live.discount_percentage ?? 0) / 100) * 100) / 100;
        const matches = quoted.some((q) => Math.abs(q - net) <= 1 || Math.abs(q - anchor) <= 1);
        if (!matches) {
          await sb.from('marketing_campaigns')
            .update({ status: 'expired', error_message: `No publicada: el precio del post ($${quoted.join(', $')}) ya no coincide con la tienda ($${net.toFixed(2)}).` })
            .eq('id', c.id).eq('status', 'approved');
          results.push({ id: c.id, date: c.date, action: 'expired:price_drift' });
          skippedThisRun.push(`${c.date} ${c.product_sku} — precio desactualizado (post $${quoted[0]}, tienda $${net.toFixed(2)})`);
          continue;
        }
      }
    }
    try {
      const res = await fetch(`${origin}/api/marketing/approve`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'x-internal-secret': secret },
        body: JSON.stringify({ campaign_id: c.id, approved: true }),
      });
      const j = (await res.json().catch(() => null)) as { status?: string; error?: string } | null;
      results.push({ id: c.id, date: c.date, action: `publish:${j?.status ?? j?.error ?? res.status}` });
    } catch (e) {
      results.push({ id: c.id, date: c.date, action: `error:${(e as Error).message.slice(0, 80)}` });
    }
  }

  // Hands-off ≠ silent: if the accuracy gate skipped anything, tell the
  // operator in one informational WhatsApp (nothing to approve — just FYI).
  if (skippedThisRun.length > 0) {
    sendWhatsAppMessage(
      OPERATOR_PHONE,
      `ℹ️ *Marketing automático:* ${skippedThisRun.length} publicación(es) NO salieron hoy por el control de exactitud:\n${skippedThisRun.map((s) => `• ${s}`).join('\n')}\n\nNada que aprobar — puedes regenerarlas o corregirlas en ${origin}/dashboard/marketing/semana`,
    ).catch((e) => console.warn('[marketing-publish] skip alert failed:', e));
  }

  const summary = { ok: true, today, auto_publish: AUTO_PUBLISH, auto_approved: autoApproved, due: due?.length ?? 0, skipped: skippedThisRun.length, results };
  console.log('[marketing-publish]', JSON.stringify(summary));
  return NextResponse.json(summary);
}
