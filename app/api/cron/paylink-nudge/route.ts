import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { randomUUID } from 'node:crypto';
import { createServiceClient, loadCustomerProfile, storeMessage } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/whatsapp';
import {
  buildPaylinkNudgeDraft,
  hasPriorFollowup,
  personWroteAfterLastInbound,
  extractProductModel,
  findCheckoutIntent,
  type NudgeLanguage,
} from '@/lib/followup';
import { detectLanguage } from '@/lib/language';
import { isInQuietHours, timezoneFromPhone } from '@/lib/timezone';
import { isCubaAdSource } from '@/lib/cuba-store';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 60;

// ─────────────────────────────────────────────────────────────────────────────
// Pay-link abandonment nudge — the same-evening sibling of send-followups.
//
// Gap it closes: the generic follow-up cron only nudges silent warm leads at
// 18-24h. A customer who already got a PayPal pay-link is in "about to pay"
// mode — 18h late is useless, ~2-4h is gold. This cron catches exactly that
// case: pay-link sent, no order recorded, customer silent, still inside the
// 24h WhatsApp window — and sends ONE payment-help nudge.
//
// SAFE BY DEFAULT: unless PAYLINK_NUDGE_ENABLED=true, every run is forced into
// dry-run (logs candidates, sends NOTHING). So the scheduled cron is harmless
// until the operator explicitly opts in after reviewing the dry-run output.
//
// One nudge only: the opener phrases live in FOLLOWUP_MARKER_PATTERNS, shared
// with send-followups, so a lead nudged here is never also nudged there.
//
// Guards (any short-circuits a candidate):
//   • Auth: CRON_SECRET bearer OR logged-in dashboard session.
//   • Force dry-run unless PAYLINK_NUDGE_ENABLED=true. `?dry=1` also forces it.
//   • Window: last activity 45 min-12 h ago (owner 2026-12-20; was 2-6 h),
//     and the customer's last message inside the 24h policy window.
//   • Customer-silent: last message is Sol's, not the customer's.
//   • Checkout intent (findCheckoutIntent): the customer said yes or asked
//     how to pay with a buy link in hand, or Sol's last message is the
//     checkout link. Store links count (PayPal-only matching died 2026-06-28).
//   • NOT already paid: no orders row for this phone in the last ~26h. (The
//     single most important guard — never nudge someone who just paid.)
//   • No prior nudge (either cron). No opt-out / escalated / closed.
//   • Quiet hours (21:00-08:00 local by phone tz).
//   • Per-run cap PAYLINK_NUDGE_MAX_SEND (default 25).
// ─────────────────────────────────────────────────────────────────────────────

// Owner 2026-12-20 ("follow the Ok"): check about an hour after the yes, not
// 2-6 h later. The dispatcher runs hourly, so the nudge lands 45-105 min after
// the last message. Upper bound 12 h so a yes given late at night is still
// caught the next morning, after quiet hours.
const WINDOW_LOWER_HOURS = 0.75;
const WINDOW_UPPER_HOURS = 12;
const MESSAGE_TAIL = 12;
const POLICY_WINDOW_HOURS = 23; // hard 24h WhatsApp window, with margin

async function isAuthorized(req: NextRequest): Promise<boolean> {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) return true;

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (supabaseUrl && supabaseAnonKey) {
    const sb = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: { getAll: () => req.cookies.getAll(), setAll: () => {} },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (user) return true;
  }

  if (!secret && process.env.VERCEL_ENV !== 'production') return true;
  return false;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

// Last 10 digits — robust to +1 / spaces / formatting drift between the WA
// number on the conversation and the phone we stamped on the order.
function phoneKey(raw: string | null | undefined): string {
  const d = (raw ?? '').replace(/\D/g, '');
  return d.slice(-10);
}

interface CandidateRow {
  id: string;
  phone_number: string;
  customer_name: string | null;
  updated_at: string;
  ad_source?: string | null;
}

interface MessageRow {
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at: string;
}

export async function GET(req: NextRequest) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const url = new URL(req.url);
  // SAFE DEFAULT: only send for real when explicitly enabled. Anything else
  // (unset, false, ?dry=1) runs but sends nothing.
  const enabled = (process.env.PAYLINK_NUDGE_ENABLED ?? '').toLowerCase() === 'true';
  const dryRun = !enabled || url.searchParams.get('dry') === '1';
  const maxSend = envNumber('PAYLINK_NUDGE_MAX_SEND', 25);

  const supabase = createServiceClient();
  const runId = randomUUID();
  const startedAt = Date.now();
  const now = Date.now();

  const lowerBound = new Date(now - WINDOW_UPPER_HOURS * 60 * 60 * 1000).toISOString();
  const upperBound = new Date(now - WINDOW_LOWER_HOURS * 60 * 60 * 1000).toISOString();

  // ── Candidate conversations: last activity 2-6h ago, eligible ──
  const { data: convRows, error: convErr } = await supabase
    .from('conversations')
    .select('id, phone_number, customer_name, updated_at, ad_source')
    .eq('channel', 'whatsapp')
    .eq('is_test', false)
    .eq('opted_out', false)
    .eq('escalated', false)
    .neq('status', 'closed')
    .not('phone_number', 'is', null)
    .gte('updated_at', lowerBound)
    .lte('updated_at', upperBound)
    .order('updated_at', { ascending: true })
    .limit(maxSend * 4);

  if (convErr) {
    return NextResponse.json(
      { error: `conversations read failed: ${convErr.message}`, run_id: runId },
      { status: 500 }
    );
  }
  const candidates = (convRows ?? []) as CandidateRow[];

  // ── Recently-paid phones (last ~26h) → the "already ordered" guard set ──
  const ordersSince = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const { data: orderRows } = await supabase
    .from('orders')
    .select('customer_phone, sender_phone, is_ship_to_cuba, is_test, created_at')
    .gte('created_at', ordersSince);
  type OrderRow = { customer_phone: string | null; sender_phone: string | null; is_ship_to_cuba: boolean | null; is_test: boolean | null; created_at: string };
  const orders = (orderRows ?? []) as OrderRow[];
  // A Tienda Cuba order keeps the RECIPIENT's phone in customer_phone and the
  // buyer's in sender_phone (optional), so both count (owner 2026-12-20).
  const paidPhoneKeys = new Set(
    orders.flatMap((o) => [phoneKey(o.customer_phone), phoneKey(o.sender_phone)]).filter(Boolean)
  );
  const cubaOrders = orders.filter((o) => o.is_ship_to_cuba && !o.is_test);

  const sent: Array<Record<string, unknown>> = [];
  const skipped: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];

  for (const c of candidates) {
    if (sent.length >= maxSend) break;

    // Guard: already paid.
    if (paidPhoneKeys.has(phoneKey(c.phone_number))) {
      skipped.push({ conversation_id: c.id, reason: 'already_ordered' });
      continue;
    }

    const { data: msgRows, error: msgErr } = await supabase
      .from('messages')
      .select('role, content, created_at')
      .eq('conversation_id', c.id)
      .order('created_at', { ascending: false })
      .limit(MESSAGE_TAIL);
    if (msgErr) {
      errors.push({ conversation_id: c.id, error: `messages read: ${msgErr.message}` });
      continue;
    }
    const msgs = (msgRows ?? []) as MessageRow[];
    if (msgs.length === 0) {
      skipped.push({ conversation_id: c.id, reason: 'no_messages' });
      continue;
    }

    // Customer must be silent (last message is Sol's).
    const last = msgs[0];
    if (last.role !== 'assistant') {
      skipped.push({ conversation_id: c.id, reason: 'customer_replied' });
      continue;
    }
    // The customer said yes (or asked how to pay) with a buy link in hand, or
    // Sol's last message is the checkout link itself. A plain quote is not it.
    const intent = findCheckoutIntent(msgs, { cubaChat: isCubaAdSource([c.ad_source]) });
    if (!intent) {
      skipped.push({ conversation_id: c.id, reason: 'no_checkout_intent' });
      continue;
    }
    // Must have engaged, and their last inbound must be inside the 24h window.
    const lastUser = msgs.find((m) => m.role === 'user');
    if (!lastUser) {
      skipped.push({ conversation_id: c.id, reason: 'no_user_messages' });
      continue;
    }
    // Tienda Cuba: the buyer's phone is optional at checkout, so a paid order
    // may not carry this WhatsApp number. If any Cuba order came in after the
    // customer's last message and it isn't clearly someone else's (a different
    // buyer phone), assume it may be theirs: never nudge someone who just paid.
    if (intent.market === 'cuba') {
      const mine = phoneKey(c.phone_number);
      const maybeTheirs = cubaOrders.some(
        (o) => Date.parse(o.created_at) >= Date.parse(lastUser.created_at) && (!phoneKey(o.sender_phone) || phoneKey(o.sender_phone) === mine)
      );
      if (maybeTheirs) {
        skipped.push({ conversation_id: c.id, reason: 'cuba_order_since_yes' });
        continue;
      }
    }
    const userAgeH = (now - Date.parse(lastUser.created_at)) / (60 * 60 * 1000);
    if (userAgeH > POLICY_WINDOW_HOURS) {
      // Last inbound is older than our tail could see, or genuinely > 23h.
      skipped.push({ conversation_id: c.id, reason: 'outside_24h_window', detail: `last inbound ${userAgeH.toFixed(1)}h` });
      continue;
    }

    // One touch-1 only — sol_followups ledger row OR legacy text markers.
    const { count: nudgeCount, error: ledgerReadErr } = await supabase
      .from('sol_followups')
      .select('id', { count: 'exact', head: true })
      .eq('conversation_id', c.id);
    // Fail closed (owner 2026-12-19): if the ledger can't be read, don't nudge.
    if (ledgerReadErr) {
      skipped.push({ conversation_id: c.id, reason: 'ledger_read_failed', detail: ledgerReadErr.message });
      continue;
    }
    // Owner 2026-12-20: a person already wrote after the customer's last
    // message → no automated nudge on top of it.
    if (personWroteAfterLastInbound(msgs, lastUser.created_at)) {
      skipped.push({ conversation_id: c.id, reason: 'person_already_followed_up' });
      continue;
    }
    const assistantMsgs = msgs.filter((m) => m.role === 'assistant').map((m) => ({ content: m.content }));
    if ((nudgeCount ?? 0) > 0 || hasPriorFollowup(assistantMsgs)) {
      skipped.push({ conversation_id: c.id, reason: 'already_nudged' });
      continue;
    }

    // Language: persisted es/en, else detect fr/ht/es/en from the last inbound.
    const profile = await loadCustomerProfile(c.phone_number);
    let language: NudgeLanguage;
    if (profile?.language === 'en' || profile?.language === 'es') {
      language = profile.language;
    } else {
      const d = detectLanguage(lastUser.content);
      language = d === 'unknown' ? 'es' : d;
    }

    // Quiet hours (customer-local).
    const tz = profile?.user_timezone ?? timezoneFromPhone(c.phone_number);
    const quiet = isInQuietHours(tz);
    if (quiet.isQuiet) {
      skipped.push({ conversation_id: c.id, reason: 'quiet_hours', detail: `local hour ${quiet.localHour} ${quiet.timezone}` });
      continue;
    }

    const draft = buildPaylinkNudgeDraft({
      customerName: c.customer_name,
      lastAssistantContent: intent.linkMessage,
      language,
      link: intent.link,
      market: intent.market,
    });

    if (dryRun) {
      sent.push({ conversation_id: c.id, phone: c.phone_number, name: c.customer_name, language, why: intent.why, market: intent.market, preview: draft });
      continue;
    }

    try {
      await sendWhatsAppMessage(c.phone_number, draft);
      await storeMessage(c.id, 'assistant', draft);
      // Ledger row — the nudge-count source for every cron + the dashboard.
      const { error: ledgerErr } = await supabase.from('sol_followups').insert({
        conversation_id: c.id,
        phone_number: c.phone_number,
        kind: 'paylink_nudge',
        sku: extractProductModel(intent.linkMessage),
        message: draft,
      });
      if (ledgerErr) console.error(`[paylink-nudge] ledger insert failed conv=${c.id}: ${ledgerErr.message}`);
      sent.push({ conversation_id: c.id, phone: c.phone_number, name: c.customer_name, language, preview: draft });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      errors.push({ conversation_id: c.id, error: message });
      skipped.push({ conversation_id: c.id, reason: 'send_failed', detail: message });
    }
  }

  return NextResponse.json({
    ok: true,
    run_id: runId,
    enabled,
    dry_run: dryRun,
    window_hours: { lower: WINDOW_LOWER_HOURS, upper: WINDOW_UPPER_HOURS },
    candidates: candidates.length,
    [dryRun ? 'would_send' : 'sent']: sent.length,
    skipped: skipped.length,
    errors: errors.length,
    max_send: maxSend,
    details: { sent, skipped, errors },
    duration_ms: Date.now() - startedAt,
  });
}
