import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { createServiceClient } from '@/lib/supabase';
import {
  reviewInteraction,
  loadReviewGroundTruth,
  pickProposal,
  saveProposal,
  summarizeQuestions,
  type CustomerQuestion,
  type CandidateLearning,
  type SolLearning,
} from '@/lib/learning';
import { formatCubaStoreBlock, isCubaAdSource, isCubaContext, loadCubaStoreFacts } from '@/lib/cuba-store';
import type { Message } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 240;

// Daily interaction-learning run. For every conversation active in the last
// `days` (default 1), an AI coach reviews Sol's side of the thread with the
// rules Sol follows today, stores the review, and proposes at most ONE lesson
// for the owner to approve. Nothing here changes what Sol reads.
// ?dry=true reviews and proposes without writing anything.

async function isAuthorized(req: NextRequest): Promise<'signed' | 'open' | null> {
  // Path 1: Vercel cron — Bearer CRON_SECRET
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) {
    return 'signed';
  }

  // Path 2: dashboard button — authenticated Supabase user via session cookie
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (supabaseUrl && supabaseAnonKey) {
    const sb = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: { getAll: () => req.cookies.getAll(), setAll: () => {} },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (user) return 'signed';
  }

  // Local dev without CRON_SECRET — allow
  if (!secret && process.env.VERCEL_ENV !== 'production') return 'open';

  return null;
}

interface ReviewableConversation {
  id: string;
  phone_number: string | null;
  customer_name: string | null;
  channel: string | null;
  ad_source: string | null;
  updated_at: string;
}

export async function GET(req: NextRequest) {
  const access = await isAuthorized(req);
  if (!access) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();
  const sb = createServiceClient();

  const days = Math.min(7, Math.max(1, Number(req.nextUrl.searchParams.get('days')) || 1));
  const limit = Math.min(40, Math.max(1, Number(req.nextUrl.searchParams.get('limit')) || 20));
  // force=true re-reviews conversations already reviewed today (overwrites).
  const dry = req.nextUrl.searchParams.get('dry') === 'true';
  const force = dry || req.nextUrl.searchParams.get('force') === 'true';

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const today = new Date().toISOString().split('T')[0];

  // 1) Conversations with recent activity.
  const { data: convs, error: convErr } = await sb
    .from('conversations')
    .select('id, phone_number, customer_name, channel, ad_source, updated_at')
    .eq('is_test', false)
    .gte('updated_at', cutoff)
    .order('updated_at', { ascending: false })
    .limit(limit);

  if (convErr) {
    // Most likely cause on a fresh deploy: migration not applied yet.
    return NextResponse.json(
      { ok: false, error: `conversations query failed: ${convErr.message}` },
      { status: 500 }
    );
  }

  const conversations = (convs ?? []) as ReviewableConversation[];
  if (conversations.length === 0) {
    return NextResponse.json({ ok: true, reviewed: 0, skipped: 0, note: 'no recent conversations' });
  }

  // 2) Skip ones already reviewed today (unless force).
  let alreadyReviewed = new Set<string>();
  if (!force) {
    const { data: existing, error: existErr } = await sb
      .from('sol_interaction_reviews')
      .select('conversation_id')
      .eq('review_date', today)
      .in('conversation_id', conversations.map((c) => c.id));
    if (existErr) {
      return NextResponse.json(
        {
          ok: false,
          error: `sol_interaction_reviews missing? ${existErr.message}. Apply supabase/migrations/20260610_sol_interaction_learning.sql`,
        },
        { status: 500 }
      );
    }
    alreadyReviewed = new Set((existing ?? []).map((r) => r.conversation_id as string));
  }

  const toReview = conversations.filter((c) => !alreadyReviewed.has(c.id));

  // Live catalog prices + house coupon codes, loaded ONCE and given to every
  // review so the judge grades "confianza" against real data instead of
  // guessing which discounts are invented (the Pecron-mirror pricing looks
  // too aggressive to be real without this).
  const groundTruth = toReview.length > 0 ? await loadReviewGroundTruth() : null;
  // Same Tienda Cuba facts Sol gets. Without them a Cuba chat can't be graded
  // fairly (the coach called the $115 panel "invented"), so it is skipped.
  const cubaFacts = toReview.length > 0 ? await loadCubaStoreFacts().catch(() => null) : null;

  // 3) Review each conversation (chunks of 4 to stay inside maxDuration).
  let reviewed = 0;
  let tooShort = 0;
  let failed = 0;
  const scores: number[] = [];
  const allCandidates: CandidateLearning[] = [];
  const dryReviews: unknown[] = [];
  const todayQuestions: Array<{ conversation_id: string; questions: CustomerQuestion[] }> = [];

  const CHUNK = 4;
  for (let i = 0; i < toReview.length; i += CHUNK) {
    // Hard time guard: leave time for the last chunk, the pick and the response.
    if (Date.now() - startedAt > (maxDuration - 100) * 1000) break;

    const chunk = toReview.slice(i, i + CHUNK);
    await Promise.all(
      chunk.map(async (conv) => {
        try {
          const { data: msgs } = await sb
            .from('messages')
            .select('id, conversation_id, role, content, handoff_detected, created_at')
            .eq('conversation_id', conv.id)
            // Only the current conversation: a customer who came back was graded
            // on a June chat (2026-12-21). One extra day keeps its beginning.
            .gte('created_at', new Date(Date.parse(cutoff) - 24 * 60 * 60 * 1000).toISOString())
            .order('created_at', { ascending: false })
            .limit(30);

          const history = ((msgs ?? []) as Message[]).reverse();
          const userMsgCount = history.filter((m) => m.role === 'user').length;
          // A follow-up or a person's message alone is not a new chat to grade.
          const wroteInWindow = history.some((m) => m.role === 'user' && Date.parse(m.created_at) >= Date.parse(cutoff));
          if (userMsgCount < 2 || !wroteInWindow) {
            tooShort++;
            return;
          }

          const isCuba =
            isCubaAdSource([conv.ad_source]) ||
            isCubaContext(
              history.filter((m) => m.role === 'user').map((m) => m.content),
              history.filter((m) => m.role === 'assistant').map((m) => m.content)
            );
          if (isCuba && !cubaFacts) {
            failed++;
            console.error('[sol-learning] Tienda Cuba facts unavailable, chat not graded:', conv.id);
            return;
          }
          const cubaRules =
            isCuba && cubaFacts
              ? formatCubaStoreBlock(cubaFacts, {
                  channel: conv.channel === 'web' ? 'web' : 'whatsapp',
                  fromCubaAd: isCubaAdSource([conv.ad_source]),
                })
              : '';

          // Language: cheap heuristic from the customer profile if present.
          let language: string | null = null;
          if (conv.phone_number) {
            const { data: profile } = await sb
              .from('customer_profiles')
              .select('language, display_name')
              .eq('phone_number', conv.phone_number)
              .maybeSingle();
            language = (profile?.language as string | null) ?? null;
            if (!conv.customer_name && profile?.display_name) {
              conv.customer_name = profile.display_name as string;
            }
          }

          const review = await reviewInteraction(
            history,
            {
              customerName: conv.customer_name,
              language,
              channel: conv.channel ?? 'whatsapp',
            },
            groundTruth,
            cubaRules
          );
          if (!review) {
            failed++;
            return;
          }

          const candidates = review.candidate_learnings.map((c) => ({ ...c, conversation_id: conv.id }));
          todayQuestions.push({ conversation_id: conv.id, questions: review.questions });
          if (dry) {
            reviewed++;
            scores.push(review.overall_score);
            allCandidates.push(...candidates);
            dryReviews.push({ customer: conv.customer_name, cuba: isCuba, ...review });
            return;
          }

          const { error: insErr } = await sb.from('sol_interaction_reviews').upsert(
            {
              conversation_id: conv.id,
              review_date: today,
              overall_score: review.overall_score,
              scores: review.scores,
              customer_sentiment: review.customer_sentiment,
              what_worked: review.what_worked,
              what_failed: review.what_failed,
              missed_opportunity: review.missed_opportunity,
              candidate_learnings: review.candidate_learnings,
              questions: review.questions,
              message_count: history.length,
              language,
              channel: conv.channel ?? 'whatsapp',
            },
            { onConflict: 'conversation_id,review_date' }
          );
          if (insErr) {
            console.warn('[sol-learning] review insert failed:', insErr.message);
            failed++;
            return;
          }

          reviewed++;
          scores.push(review.overall_score);
          allCandidates.push(...candidates);
        } catch (err) {
          failed++;
          console.warn('[sol-learning] review error for', conv.id, err);
        }
      })
    );
  }

  // 4) At most one lesson, saved as 'proposed' for the owner. While one is
  // still waiting for an answer no other is added, so they never pile up.
  let result: string;
  let error: string | null = null;
  let proposal: CandidateLearning | null = null;
  const { data: lessons, error: lessonsErr } = await sb.from('sol_learnings').select('directive, status');
  const known = (lessons ?? []) as Array<Pick<SolLearning, 'directive' | 'status'>>;
  if (lessonsErr) {
    result = 'failed';
    error = lessonsErr.message;
  } else if (!dry && known.some((l) => l.status === 'proposed')) {
    result = 'waiting_for_owner';
  } else {
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const { data: earlier, error: qErr } = await sb
      .from('sol_interaction_reviews')
      .select('conversation_id, questions')
      .gte('review_date', since30d)
      .order('created_at', { ascending: false });
    if (qErr) console.warn('[sol-learning] question history unavailable:', qErr.message);
    const asked = summarizeQuestions([...todayQuestions, ...((earlier ?? []) as typeof todayQuestions)]);
    const outcome = await pickProposal({
      asked,
      candidates: allCandidates,
      known,
      cubaRules: cubaFacts ? formatCubaStoreBlock(cubaFacts, { channel: 'whatsapp' }) : '',
    });
    result = outcome.result;
    if (outcome.result === 'failed') error = outcome.error;
    if (outcome.result === 'proposed') {
      proposal = outcome.candidate;
      const saveErr = dry ? null : await saveProposal(proposal);
      if (saveErr) {
        result = 'failed';
        error = saveErr;
      }
    }
  }
  if (!dry) {
    const { error: runErr } = await sb.from('sol_learning_runs').insert({
      reviewed,
      too_short: tooShort,
      failed,
      candidates: allCandidates.length,
      result,
      error,
    });
    if (runErr) console.error('[sol-learning] run row not saved:', runErr.message);
  }

  const avgScore = scores.length
    ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10
    : null;

  return NextResponse.json({
    ok: true,
    window_days: days,
    candidates_considered: toReview.length,
    reviewed,
    skipped_already_reviewed: conversations.length - toReview.length,
    skipped_too_short: tooShort,
    failed,
    avg_score: avgScore,
    new_candidate_learnings: allCandidates.length,
    result,
    error,
    // Chat text only for a signed-in user or the cron secret, never on an open preview.
    ...(access === 'signed' ? { proposal } : {}),
    // Counts only: no customer text.
    question_types: summarizeQuestions(todayQuestions).map(({ type, chats, not_answered }) => ({ type, chats, not_answered })),
    ...(dry && access === 'signed' ? { dry: true, reviews: dryReviews, questions: summarizeQuestions(todayQuestions), candidates: allCandidates } : {}),
    duration_ms: Date.now() - startedAt,
  });
}
