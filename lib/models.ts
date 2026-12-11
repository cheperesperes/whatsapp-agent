// ============================================================
// Model configuration — one place for every Claude model Sol uses.
// ============================================================
// Override on Vercel without a deploy:
//   SOL_MODEL         customer-facing replies (default: claude-sonnet-5-5)
//   SOL_HELPER_MODEL  classifier / extraction / lead scoring (default: claude-haiku-5-5)
//   SOL_REVIEW_MODEL  nightly interaction review + coaching (default: SOL_MODEL)
// Rollback = set SOL_MODEL=claude-sonnet-4-6 and SOL_HELPER_MODEL=claude-haiku-4-5-20251001.

export const SOL_MODEL = process.env.SOL_MODEL?.trim() || 'claude-sonnet-5-5';
export const HELPER_MODEL = process.env.SOL_HELPER_MODEL?.trim() || 'claude-haiku-5-5';
export const REVIEW_MODEL = process.env.SOL_REVIEW_MODEL?.trim() || SOL_MODEL;

/**
 * Spread thinkingOff(<model>) into every Sol messages.create() call. The 5.5 models think by default
 * (adaptive thinking) and, with a small max_tokens, spend the whole budget
 * on the thinking block — the reply then has NO text block (prod incident
 * 2026-10-27: "stop=max_tokens blocks=thinking" on every Sol reply). Sol's
 * answers are short, latency-bound chat turns: thinking off is the right
 * default.
 */
// Each model family takes a DIFFERENT "thinking off" value, and a wrong one is
// a 400 that kills the call (Anthropic docs, build-with-claude/thinking, table
// "Accepted thinking.type values"):
//   claude-sonnet-5-x  -> rejects 'disabled'; wants 'between_tools' (up-front thinking off)
//   claude-haiku-5-x   -> rejects 'between_tools'; takes 'disabled' (effort high or below;
//                         default effort is medium, and we never raise it)
//   claude-opus-5-x    -> rejects both; thinking cannot be turned off -> send nothing
//   older models (haiku-4-5, sonnet-4-6 rollback) -> 'disabled'
// Bug this fixes: one constant ('between_tools') was spread into EVERY call, so the
// HELPER_MODEL (Haiku 5.5) calls returned 400 — classifier, lead scoring, customer
// facts and KB suggestions (Vercel logs 2026-11-19: "thinking.type.between_tools is
// not supported for this model"; kb_suggestions and lead_scored_at last written
// 2026-10-27, the day the constant shipped in #344).
// The pinned SDK's types predate both values; the cast keeps tsc happy while the
// wire value is exactly what the API accepts for that model.
type ThinkingOff = { thinking?: { type: 'disabled' } };

export function thinkingOff(model: string): ThinkingOff {
  const m = (model || '').toLowerCase();
  if (/^claude-sonnet-5/.test(m)) {
    return { thinking: { type: 'between_tools' } } as unknown as ThinkingOff;
  }
  if (/^claude-opus-5/.test(m)) return {};
  return { thinking: { type: 'disabled' } };
}
