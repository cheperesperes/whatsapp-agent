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

// A greeting at the very start. Two shapes only, so the introduction can never
// land inside a word (2026-12-20: "Hola 😊 Para la Tienda C Soy Sol… uba"):
//  1. a greeting that ENDS with "!" or "." within a few words
//     ("¡Hola!", "¡Hola, María!", "Hola, buenas tardes.");
//  2. otherwise just the greeting word, its emoji and an optional comma
//     ("Hola 😊", "Hola,").
const GREETING_WORD = '(?:hola|hi|hello|hey|buenas(?:\\s+(?:tardes|noches))?|buenos\\s+d[ií]as)';
const EMOJI = '(?:\\s*(?:\\p{Extended_Pictographic}|\\uFE0F|\\u200D))*';
const GREETING_RE = new RegExp(
  `^(\\s*(?:¡\\s*)?${GREETING_WORD}(?![\\p{L}\\p{N}])(?:[^\\n.!?]{0,20}[!.]|${EMOJI},?))\\s*`,
  'iu'
);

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
    let greeting = g[1].trim();
    let rest = text.slice(g[0].length);
    if (/,$/.test(greeting) || /[\p{L}\p{N}]$/u.test(greeting)) {
      // "Hola, aquí puede…" → "Hola. Soy Sol… Aquí puede…"
      greeting = greeting.replace(/,$/, '') + '.';
      rest = rest.replace(/^\p{Ll}/u, (ch) => ch.toUpperCase());
    }
    return { text: `${greeting} ${line}${rest ? (/^[-*•\d]/.test(rest) ? '\n\n' : ' ') + rest : ''}`, added: true };
  }
  return { text: `${line}${/^[-*•\d]/.test(text.trim()) ? '\n\n' : ' '}${text}`, added: true };
}
