import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase';
import {
  violatesHardRules,
  invalidateLearningsCache,
  LEARNING_CATEGORIES,
  MAX_ACTIVE_LEARNINGS,
  type LearningCategory,
  type LearningScope,
} from '@/lib/learning';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Operator management of sol_learnings (session-protected by middleware).
// POST = add manual coaching directive. PATCH = approve/reject a proposed
// lesson (optionally with the owner's wording) or activate/retire a row.

export async function POST(req: NextRequest) {
  let body: { directive?: string; category?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const directive = (body.directive ?? '').trim().slice(0, 220);
  if (directive.length < 10) {
    return NextResponse.json({ error: 'directive too short (min 10 chars)' }, { status: 400 });
  }
  if (violatesHardRules(directive)) {
    return NextResponse.json(
      {
        error:
          'La directiva viola una regla dura (precios, tiempos de entrega, Cuba o cupones no van en el coaching).',
      },
      { status: 400 }
    );
  }
  const category = LEARNING_CATEGORIES.includes(body.category as LearningCategory)
    ? (body.category as string)
    : 'general';

  const sb = createServiceClient();
  const { data, error } = await sb
    .from('sol_learnings')
    .insert({ directive, category, source: 'manual', status: 'active' })
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  invalidateLearningsCache();
  return NextResponse.json({ ok: true, learning: data });
}

export async function PATCH(req: NextRequest) {
  let body: { id?: string; status?: string; directive?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const id = (body.id ?? '').trim();
  const status = ['active', 'retired', 'rejected'].includes(body.status ?? '') ? body.status! : null;
  if (!id || !status) {
    return NextResponse.json({ error: 'id and status (active|retired|rejected) required' }, { status: 400 });
  }

  const sb = createServiceClient();
  const { data: row, error: readErr } = await sb
    .from('sol_learnings')
    .select('directive, scope')
    .eq('id', id)
    .maybeSingle();
  if (readErr) return NextResponse.json({ error: readErr.message }, { status: 500 });
  if (!row) return NextResponse.json({ error: 'learning not found' }, { status: 404 });

  const directive = (body.directive ?? row.directive).trim().slice(0, 220);
  if (status === 'active') {
    if (directive.length < 10 || violatesHardRules(directive, row.scope as LearningScope)) {
      return NextResponse.json(
        { error: 'La lección es muy corta o toca precios, plazos, cupones o una regla de la casa.' },
        { status: 400 }
      );
    }
    const { count, error: countErr } = await sb
      .from('sol_learnings')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active');
    if (countErr) return NextResponse.json({ error: countErr.message }, { status: 500 });
    if ((count ?? 0) >= MAX_ACTIVE_LEARNINGS) {
      return NextResponse.json(
        { error: `Ya hay ${MAX_ACTIVE_LEARNINGS} lecciones activas. Retire una primero.` },
        { status: 409 }
      );
    }
  }

  const now = new Date().toISOString();
  const { error } = await sb
    .from('sol_learnings')
    .update({ status, directive, decided_at: now, updated_at: now })
    .eq('id', id);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  invalidateLearningsCache();
  return NextResponse.json({ ok: true });
}
