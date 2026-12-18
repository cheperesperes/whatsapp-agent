/**
 * AI disclosure on Sol's first reply (owner 2026-12-17).
 *
 * Why: saying the customer is talking to an AI assistant is a standard (and in
 * California a legal safe harbor for bots that sell — Cal. Bus. & Prof. Code
 * §17940). The prompt asks Sol to introduce itself on turn 1, but the
 * 2026-12-17 self-check found 2 of 4 chats that opened with a concrete
 * question got no introduction. This makes it deterministic: if Sol's FIRST
 * reply in a conversation doesn't already say it's a virtual assistant, one
 * short line is added. Never on later replies.
 */

const DISCLOSED_RE =
  /asistente virtual|asistente de (?:ia|inteligencia artificial)|inteligencia artificial|virtual assistant|ai assistant|\bsoy una ia\b|\bi'?m an ai\b|asistan vity[eè]l|assistante virtuelle/i;

const LINE: Record<'es' | 'en', string> = {
  es: 'Soy Sol, la asistente virtual de Oiikon.',
  en: "I'm Sol, Oiikon's virtual assistant.",
};

// A greeting at the very start ("¡Hola!", "Hola,", "Hi!", "Buenas tardes,").
const GREETING_RE = /^(\s*(?:¡\s*)?(?:hola|hi|hello|hey|buenas(?:\s+(?:tardes|noches))?|buenos\s+d[ií]as)\b[^\n.!?]{0,20}[!.,]?)\s*/i;

export function hasAiDisclosure(text: string): boolean {
  return DISCLOSED_RE.test(text ?? '');
}

/**
 * @param reply        the final text about to be sent
 * @param isFirstReply true when the conversation has no earlier assistant message
 * @param lang         reply language; anything but 'es' gets the English line
 */
export function ensureFirstReplyDisclosure(
  reply: string,
  isFirstReply: boolean,
  lang: string | null | undefined
): { text: string; added: boolean } {
  const text = reply ?? '';
  if (!isFirstReply || !text.trim() || hasAiDisclosure(text)) return { text, added: false };
  const line = LINE[lang === 'es' ? 'es' : 'en'];
  const g = text.match(GREETING_RE);
  if (g) {
    // "¡Hola! La F1000…" → "¡Hola! Soy Sol, la asistente virtual de Oiikon. La F1000…"
    const greeting = g[1].trim();
    const rest = text.slice(g[0].length);
    return { text: `${greeting} ${line}${rest ? (/^[-*•\d]/.test(rest) ? '\n\n' : ' ') + rest : ''}`, added: true };
  }
  return { text: `${line}${/^[-*•\d]/.test(text.trim()) ? '\n\n' : ' '}${text}`, added: true };
}
