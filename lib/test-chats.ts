// ─────────────────────────────────────────────────────────────────────────────
// Test chats (owner 2026-12-19: "clean all test chats to avoid Sol reporting
// customer chats that are not real").
//
// A conversation marked `is_test` is hidden from every report, digest, metric,
// follow-up and audience upload. These helpers decide, when a conversation is
// created, whether it is obviously a test:
//
//   WhatsApp — fictional US numbers +1 555-xxx-xxxx (never assigned to real
//              people) and Meta's sample webhook number +1 631 555 1181.
//   Web      — the real website chat widget (public/widget.js) always creates
//              its session id with crypto.randomUUID(), or, on old browsers,
//              'sess-' + base36 + '-' + Date.now(). Any other session id comes
//              from a script, a QA run or a manual API call, not from a visitor.
//
// The owner's test phone (…0580) and owner line (…4893) were marked by hand
// and stay marked; this file does not change existing rows.
// ─────────────────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WIDGET_FALLBACK_RE = /^sess-[a-z0-9]+-\d{10,}$/i;
const META_SAMPLE_NUMBER = '16315551181';

export function isTestPhone(phone: string | null | undefined): boolean {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (!digits) return false;
  return /^1555\d{7}$/.test(digits) || digits === META_SAMPLE_NUMBER;
}

export function isTestWebSession(sessionId: string | null | undefined): boolean {
  const id = (sessionId ?? '').trim();
  if (!id) return false;
  if (UUID_RE.test(id)) return false;
  if (WIDGET_FALLBACK_RE.test(id)) return false;
  return true;
}
