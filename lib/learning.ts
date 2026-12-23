import { thinkingOff } from './models';
import { textOf } from './anthropic-text';
import Anthropic from '@anthropic-ai/sdk';
import { createServiceClient } from './supabase';
import { SOL_STYLE_RULES } from './anthropic';
import type { Message } from './types';

// ============================================================
// Sol interaction-learning loop.
//
// Daily cron (/api/cron/sol-learning) reviews recent conversations with a
// Claude judge that grades with the SAME rules Sol follows today (reply style +
// the Tienda Cuba block for Cuba chats), stores one review per conversation per
// day in `sol_interaction_reviews`, and proposes AT MOST ONE lesson. A lesson
// is saved as status='proposed' and reaches Sol only after the owner approves
// it (owner decision 2026-12-21). Active lessons never change by themselves.
// ============================================================

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Same model Sol replies with. Reviews run offline in a cron (not in the
// reply path), so we can afford the better judge over Haiku.
import { REVIEW_MODEL } from './models';
const REVIEW_TIMEOUT_MS = 45_000;

export const MAX_ACTIVE_LEARNINGS = 12;

export type ReviewDimensionId =
  | 'calidez_humana'
  | 'obsesion_cliente'
  | 'confianza'
  | 'solo_lo_pedido'
  | 'cierre_natural'
  | 'traspaso_a_tiempo'
  | 'idioma_tono';

export const REVIEW_DIMENSION_LABELS: Record<ReviewDimensionId, string> = {
  calidez_humana: 'Calidez humana (persona real, cortés sin exagerar)',
  obsesion_cliente: 'Resuelve lo que necesita (lo que le sirve, no lo más caro)',
  confianza: 'Confianza (preciso, nada inventado, sin sobreprometer)',
  solo_lo_pedido: 'Solo lo que preguntó (corto, sin extras, sin repetir)',
  cierre_natural: 'Cierre sin presión (link cuando quiere comprar, sin insistir)',
  traspaso_a_tiempo: 'Pasa a una persona a tiempo',
  idioma_tono: 'Idioma y tono (idioma correcto, fraseo nativo)',
};

const REVIEW_DIMENSION_IDS: ReviewDimensionId[] = [
  'calidez_humana',
  'obsesion_cliente',
  'confianza',
  'solo_lo_pedido',
  'cierre_natural',
  'traspaso_a_tiempo',
  'idioma_tono',
];

export const LEARNING_CATEGORIES = [
  'apertura',
  'descubrimiento',
  'recomendacion',
  'objeciones',
  'cierre',
  'tono',
  'general',
] as const;
export type LearningCategory = (typeof LEARNING_CATEGORIES)[number];

/** Which chats a lesson applies to: every chat, Tienda Cuba chats, U.S. chats. */
export type LearningScope = 'all' | 'cuba' | 'usa';

export interface CandidateLearning {
  directive: string;
  category: string;
  rationale: string;
  /** Evidence shown to the owner. The two quotes must exist in the chat. */
  customer_said: string;
  sol_said: string;
  better_reply: string;
  scope: LearningScope;
  conversation_id?: string;
}

// ------------------------------------------------------------
// What customers ask (owner 2026-12-21). The types come from reading every
// December 2026 customer message.
// ------------------------------------------------------------
export const QUESTION_TYPES = {
  entrega_zona: '¿Llega a mi lugar en Cuba?',
  entrega_fuera_cuba: '¿Entregan en EE.UU. o en otro país?',
  costo_entrega: '¿Cuánto cuesta la entrega?',
  tiempo_entrega: '¿Cuánto tarda?',
  recogida: '¿Se puede recoger?',
  precio: '¿Cuánto cuesta el producto?',
  como_comprar: '¿Cómo lo compro?',
  como_pagar: '¿Cómo o cuándo se paga?',
  ubicacion_confianza: '¿Dónde están? ¿Es una tienda real?',
  compatibilidad: '¿Me sirve con mi equipo?',
  capacidad: '¿Qué enciende? ¿Cuál necesito?',
  caracteristicas: 'Watts, peso, medidas, marca',
  otro_producto: '¿Tienen otro producto?',
  fotos: 'Pide una foto',
  garantia_devolucion: 'Garantía o devolución',
  estado_pedido: '¿Dónde está mi pedido?',
  llamada_persona: 'Quiere una llamada o una persona',
  otra: 'Otra',
} as const;
export type QuestionType = keyof typeof QUESTION_TYPES;
export type Answered = 'si' | 'a_medias' | 'no';
export interface CustomerQuestion {
  type: QuestionType;
  customer_said: string;
  answered: Answered;
}

export interface QuestionSummary {
  type: QuestionType;
  label: string;
  chats: number;
  not_answered: number;
  example: string;
}

/** Chats per question type. A chat reviewed on two days counts once, with its
 * newest review. Pass the rows newest first. */
export function summarizeQuestions(
  rows: Array<{ conversation_id: string; questions: CustomerQuestion[] | null }>
): QuestionSummary[] {
  const byType = new Map<QuestionType, Map<string, CustomerQuestion>>();
  for (const row of rows) {
    const inThisReview = new Map<QuestionType, CustomerQuestion>();
    for (const q of row.questions ?? []) {
      if (!(q.type in QUESTION_TYPES)) continue;
      const prev = inThisReview.get(q.type);
      if (!prev || (prev.answered === 'si' && q.answered !== 'si')) inThisReview.set(q.type, q);
    }
    for (const [type, q] of inThisReview) {
      const chats = byType.get(type) ?? new Map<string, CustomerQuestion>();
      if (!chats.has(row.conversation_id)) chats.set(row.conversation_id, q);
      byType.set(type, chats);
    }
  }
  return [...byType.entries()]
    .map(([type, chats]) => {
      const all = [...chats.values()];
      const missed = all.filter((q) => q.answered !== 'si');
      return {
        type,
        label: QUESTION_TYPES[type],
        chats: all.length,
        not_answered: missed.length,
        example: (missed[0] ?? all[0]).customer_said,
      };
    })
    .sort((a, b) => b.chats - a.chats || b.not_answered - a.not_answered);
}

export interface InteractionReview {
  questions: CustomerQuestion[];
  overall_score: number;
  scores: Record<ReviewDimensionId, number>;
  customer_sentiment: 'contento' | 'neutral' | 'frustrado';
  what_worked: string;
  what_failed: string;
  missed_opportunity: string | null;
  candidate_learnings: CandidateLearning[];
}

export interface SolLearning {
  id: string;
  directive: string;
  category: string;
  rationale: string | null;
  status: 'active' | 'proposed' | 'rejected' | 'retired';
  source: 'auto' | 'manual';
  times_reinforced: number;
  scope: LearningScope;
  created_at: string;
  updated_at: string;
}

// ------------------------------------------------------------
// Hard guardrails — standing house rules the learning loop must NEVER
// override, no matter what a review suggests. Enforced twice: stated in
// both AI prompts AND regex-screened before any directive is persisted.
// ------------------------------------------------------------

export const LEARNING_HARD_CONSTRAINTS = `REGLAS DURAS (NUNCA propongas aprendizajes que las violen — descártalos):
- NUNCA precios, montos en $, porcentajes de descuento ni códigos de cupón: los precios y ofertas vienen del catálogo del sistema, no del coaching.
- NUNCA propongas prohibir o esconder el precio de catálogo o un cupón vigente: dar el precio/cupón cuando el cliente pregunta es CORRECTO (regla de la casa). Solo el precio en el turno 1 sin que lo pidan está mal.
- NUNCA tiempos ni fechas de entrega ("llega en X días", "tarda N semanas"). Regla de la casa: no prometer fechas; decir que el pedido se prepara para enviar lo antes posible y que enviamos el tracking.
- NUNCA cambiar las reglas de idioma (español/inglés estricto según el cliente) ni el flujo de pago [[PAYLINK]].
- NUNCA datos de la tienda (zonas de entrega, plazos, costos, formas de pago, reglas legales): viven en las reglas del sistema y cambian ahí, no en el coaching.
- Nada específico de UN cliente (nombres, ciudades, presupuestos): solo comportamientos generalizables a cualquier conversación.
- REGLAS DEL DUEÑO (2026-12-17) — Sol responde SOLO lo que el cliente preguntó, corto, sin pregunta al final y sin presión. NUNCA propongas que Sol: termine con una pregunta o una invitación; haga una pregunta de descubrimiento antes de responder lo que le preguntaron; ofrezca algo que no pidió (Affirm o pagos mensuales, accesorios, bundles o combos, paneles, otro equipo, otra opción); repita beneficios, el producto o el link ya dichos; use urgencia; o insista ante "no", "no gracias", "lo voy a pensar" o "después" (ni "capture el contacto"). Pedir un dato está bien SOLO si hace falta para responder lo que preguntó.`;

/**
 * Owner rule 2026-12-17 ("I don't want Sol to overreach the customer"): a
 * learned directive must never tell Sol to add what the customer didn't ask
 * for. Blocks closing questions, unasked Affirm/upsell/bundles, re-pitching
 * in follow-ups and "capture the contact" on "lo voy a pensar". A directive
 * that FORBIDS those ("No cierres con pregunta") or makes them conditional on
 * the customer asking ("Si el cliente pregunta por pagos, menciona Affirm")
 * stays legal. Exported for unit testing.
 */
export function pushesOverreach(directive: string): boolean {
  const d = directive ?? '';
  // Negation must sit right before the verb ("No cierres…", "nunca termines…"),
  // not earlier in the sentence ("sin explicación, haz una pregunta…").
  const NEG = /\b(no|nunca|jam[aá]s|sin|evita|evitar)\s+([a-záéíóúñ]+\s+)?$/i;
  const CONDITIONAL_ASK = /\b(si|cuando|solo si|sólo si)\s+(el cliente\s+)?(lo\s+)?(pregunta|pide|solicita|menciona)\b/i;
  const patterns: RegExp[] = [
    /\b(cierra|cierre|termina|finaliza|acaba|remata)\w*\s+(siempre\s+)?con\s+(una\s+|UNA\s+)?(pregunta|invitaci[oó]n)/gi,
    /\b(haz|has|lanza|formula)\s+(una\s+|UNA\s+)?pregunta\s+(de\s+)?(uso|necesidad|descubrimiento|causa ra[ií]z)/gi,
    /\b(haz|has|lanza|formula)\s+(una\s+|UNA\s+)?pregunta\b[^.;]{0,50}\bantes de\b/gi,
    /\bcaptura\w*\s+(el\s+)?contacto/gi,
    /\b(micro-?beneficio|retoma\w*\s+el\s+beneficio|a[nñ]ade\s+un\s+(nuevo\s+)?[aá]ngulo)/gi,
    /\b(ofrece|ofr[eé]cele|menciona|sugiere|prop[oó]n|agrega|a[nñ]ade)\w*\b[^.;]{0,40}\b(affirm|financiamiento|mensualidades|pagos? mensual(es)?|bundle|combo|accesorios?|paneles?)\b/gi,
  ];
  for (const re of patterns) {
    for (const m of d.matchAll(re)) {
      const before = d.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
      if (NEG.test(before)) continue;
      // Conditional on the customer asking → allowed (only for offer-type matches).
      const sentence = d.slice(0, (m.index ?? 0) + m[0].length);
      if (/affirm|financiamiento|mensualidades|mensual|bundle|combo|accesorio|panel/i.test(m[0]) && CONDITIONAL_ASK.test(sentence)) continue;
      return true;
    }
  }
  return false;
}

/**
 * Regex screen applied to every directive before it's saved. Belt &
 * suspenders on top of the prompt-level constraints: blocks price amounts,
 * delivery-time promises, Cuba mentions and coupon-looking strings.
 * Exported for unit testing.
 */
export function violatesHardRules(directive: string, scope: LearningScope = 'all'): boolean {
  const d = directive ?? '';
  // A directive that BANS quoting catalog prices/coupons is itself a violation:
  // the house prompt's GOLDEN RULE says answer a price ask with the price.
  // (Real incident: the judge distilled "Nunca incluyas precios… ni códigos de
  // cupón" from false hallucination verdicts and Sol started dodging price
  // questions.) Turn-1-scoped rules ("no abras con precio") stay legal.
  const bansPricing =
    /\b(nunca|jam[aá]s|no)\s+(incluyas|des|menciones|compartas|digas|reveles|env[ií]es|muestres|publiques|ofrezcas)\b[^.;]{0,80}\b(precios?|montos?|descuentos?|cupon(es)?|c[oó]digos?)\b/i.test(d) &&
    !/(primer turno|turno 1|apertura|antes de)/i.test(d);
  return (
    bansPricing ||
    pushesOverreach(d) ||
    // A lesson that reaches U.S. chats must not bring up Cuba (USA-only filter).
    (scope !== 'cuba' && /\b(cuba|cubano|cubana|la isla)\b/i.test(d)) ||
    /\$\s?\d/.test(d) ||
    /\b\d+\s*%/.test(d) ||
    // Spelled-out money: "1000 dolares", "mil dólares", "USD 900", "900 usd"
    /\b\d[\d.,]*\s*(d[oó]lar(es)?|dollars?|usd|eur|pesos?)\b/i.test(d) ||
    /\busd\s*\$?\d/i.test(d) ||
    // Delivery time: N days/weeks/hours (incl. bare "48 horas", "72h")
    /\b\d+\s*(d[ií]as?|days?|semanas?|weeks?|h|hrs?|horas?)\b/i.test(d) ||
    /\b(cup[oó]n|coupon|c[oó]digo)\s+[A-Z0-9]{4,}\b/.test(d)
  );
}

function clampScore(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? Math.round(value) : NaN;
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function cleanJsonText(text: string): string {
  return text.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
}

// ------------------------------------------------------------
// 1) Per-conversation review (the judge)
// ------------------------------------------------------------

/**
 * Ground truth for the "confianza" dimension: the live catalog prices
 * (sell + Pecron-mirror list price) and every house coupon code. Without
 * this the judge has nothing to check quoted prices against and flags the
 * aggressive pecron.com-mirrored discounts (e.g. ~$2,299~ $999) as
 * "invented" — false verdicts that then poison sol_learnings. Loaded once
 * per cron run and passed to every reviewInteraction() call. Returns null
 * on any failure so the review still runs (just without price grading).
 */
export function stockLabel(inStock: boolean | null, status: string | null | undefined): string {
  if (inStock !== false) return '';
  if (status === 'discontinued') return ' · DESCONTINUADO (no regresa)';
  if (status === 'pre_order') return ' · PREORDEN (sí se vende, sin fecha prometida)';
  return ' · AGOTADO';
}

// A Cuba chat can turn into a U.S. sale. The coach only had the Cuba rules
// there, so on 2026-12-22 it called the real free shipping "invented" and
// proposed ending the chat (owner rejected it on 2026-12-23).
export const US_BUYER_IN_CUBA_CHAT = `SI EL CLIENTE QUIERE RECIBIR EL EQUIPO EN EE.UU. (lo dice, da un estado o una dirección de EE.UU., o escribe "Shipping to the USA"): desde ese mensaje valen las reglas de la tienda normal de EE.UU. y NO las de la Tienda Cuba.
• Es CORRECTO, nunca "inventado": envío gratis a los 48 estados contiguos, 30 días para devolver, los precios del catálogo de EE.UU. y sus formas de pago.
• La venta sigue en este mismo chat: Sol ayuda a elegir el equipo. NO propongas mandarlo solo a la página web ni terminar la conversación.
• El panel Waaree de la Tienda Cuba no se envía a EE.UU.; decirlo es correcto.`;

export async function loadReviewGroundTruth(): Promise<string | null> {
  try {
    const sb = createServiceClient();
    const [catRes, codeRes, statusRes] = await Promise.all([
      sb
        .from('agent_product_catalog')
        .select('sku, name, sell_price, original_price, in_stock')
        .order('sku'),
      sb.from('discount_codes').select('code, discount_type, discount_value, is_active'),
      sb.from('products').select('sku, availability_status'),
    ]);
    const statusBySku = new Map(
      ((statusRes.data ?? []) as Array<{ sku: string; availability_status: string | null }>).map((r) => [r.sku, r.availability_status])
    );
    const products = (catRes.data ?? []) as Array<{
      sku: string;
      name: string | null;
      sell_price: string | number | null;
      original_price: string | number | null;
      in_stock: boolean | null;
    }>;
    const codes = (codeRes.data ?? []) as Array<{
      code: string;
      discount_type: string | null;
      discount_value: string | number | null;
      is_active: boolean | null;
    }>;
    if (products.length === 0) return null;

    const catalogLines = products
      .filter((p) => p.sku && p.sell_price != null)
      .map((p) => {
        const sell = Number(p.sell_price);
        const orig = Number(p.original_price);
        const before = orig > sell ? ` (antes $${orig})` : '';
        return `- ${p.sku}: $${sell}${before}${stockLabel(p.in_stock, statusBySku.get(p.sku))}`;
      });
    const codeLines = codes
      .filter((c) => c.code)
      .map((c) => {
        const value =
          c.discount_type === 'percentage'
            ? `${Number(c.discount_value)}%`
            : `$${Number(c.discount_value)}`;
        return `- ${c.code}: ${value}${c.is_active ? '' : ' (inactivo hoy)'}`;
      });

    return `DATOS VERIFICADOS DEL SISTEMA — precios y cupones REALES de la casa (ground truth para "confianza"):
Catálogo (precio actual; "antes" = precio de lista del fabricante, espejo de pecron.com — citarlo tachado junto al precio actual es CORRECTO, no un descuento inventado):
${catalogLines.join('\n')}
Cupones de la casa (TODOS existen de verdad; los "inactivo hoy" pudieron estar vigentes cuando Sol los usó — la conversación puede ser de días atrás, así que NO los marques como inventados):
${codeLines.join('\n')}
Marca una falla de confianza por precio/cupón SOLO cuando el dato NO aparece aquí ni es coherente con esta lista.`;
  } catch (err) {
    console.warn('[loadReviewGroundTruth] failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

// Sol answers within seconds of the customer's message (the webhook dies at
// 60 s). A later "assistant" message is the owner writing by hand or an automated
// follow-up: both are stored with the same role, and the coach used to grade
// them as Sol ("Sync catalog", the owner's reply to Ali on 2026-12-20).
const SOL_REPLY_WINDOW_MS = 90_000;

export function labelThread(history: Message[]): string {
  let lastUserAt: number | null = null;
  return history
    .map((m) => {
      const at = Date.parse(m.created_at);
      if (m.role === 'user') {
        lastUserAt = at;
        return `CLIENTE: ${m.content}`;
      }
      const isSol = lastUserAt === null || Number.isNaN(at) || at - lastUserAt <= SOL_REPLY_WINDOW_MS;
      return `${isSol ? 'SOL' : 'OTRO'}: ${m.content}`;
    })
    .join('\n');
}

const squash = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();

/** True when `quote` is really one of that speaker's messages (or part of one). */
export function quoteIsReal(quote: string, thread: string, speaker: 'CLIENTE' | 'SOL'): boolean {
  const q = squash(quote);
  if (q.length < 2) return false;
  return thread
    .split(/\n(?=(?:CLIENTE|SOL|OTRO): )/)
    .some((part) => part.startsWith(`${speaker}: `) && squash(part.slice(speaker.length + 2)).includes(q));
}

export async function reviewInteraction(
  history: Message[],
  meta: { customerName?: string | null; language?: string | null; channel?: string | null },
  groundTruth?: string | null,
  /** The Tienda Cuba block Sol had in this chat; '' for a U.S. chat. */
  cubaRules = ''
): Promise<InteractionReview | null> {
  const userMsgCount = history.filter((m) => m.role === 'user').length;
  if (userMsgCount < 2) return null;

  const thread = labelThread(history.slice(-24));
  const isCuba = cubaRules.length > 0;

  const prompt = `Eres coach de calidad de un equipo de ventas por WhatsApp. Evalúas a Sol (agente de Oiikon, estaciones de energía portátil) con las REGLAS DEL DUEÑO (2026-12-17): responder SOLO lo que el cliente preguntó, corto y con datos correctos; nada de extras que no pidió, nada de pregunta al final, nada de presión; y pasar a una persona a tiempo. La meta es que Sol se sienta HUMANA — cálida, natural, cortés sin exagerar — y que el cliente compre cuando ÉL quiera, no porque lo empujaron.

REGLAS VIGENTES DE SOL EN ESTE CHAT (son la única vara de medir; mandan sobre cualquier criterio general de abajo):
<reglas>
${SOL_STYLE_RULES}
${cubaRules ? `${cubaRules}\n\n${US_BUYER_IN_CUBA_CHAT}` : 'Este chat es de la tienda de EE.UU.'}
</reglas>
Lo que estas reglas permiten o piden es CORRECTO y NUNCA baja la nota${isCuba ? ': en la PRIMERA respuesta a quien llega por un anuncio, presentarse como la asistente virtual y decir el producto anunciado con su precio y las provincias de entrega; dar el precio, la zona, el plazo y el costo de entrega de la Tienda Cuba, pedir el municipio como frase, y cerrar la PRIMERA respuesta con la pregunta permitida' : ': cerrar la PRIMERA respuesta con la pregunta corta permitida'}. Si una regla es más nueva que la conversación y ya corrige la falla, NO propongas ese aprendizaje: ya está resuelto.

Evalúa SOLO los mensajes de SOL (al cliente no se le evalúa). Los mensajes marcados OTRO son de una persona del equipo o un recordatorio automático: úsalos como contexto, NO los evalúes ni saques aprendizajes de ellos. Puntúa cada dimensión de 1 a 5 (5 = nivel top seller):

1. calidez_humana — Suena a persona real: saludo cálido, usa el nombre del cliente si lo sabe, refleja su tono, cortés sin exagerar (nada de "¡Perfecto!" o "¡Excelente pregunta!" en cada mensaje), máximo un emoji. 1-2 si suena a plantilla o a folleto.
2. obsesion_cliente — Resolvió lo que el cliente NECESITABA, recomendó lo que le sirve (no lo más caro) y pidió un dato SOLO si hacía falta para responder lo que preguntó. Si preguntó el precio, se lo dio (no lo escondió detrás de una pregunta).
3. confianza — Preciso y honesto: nada inventado, no sobrepromete, reconoce límites del equipo cuando aplica, consistente con el catálogo. Como Amazon: la confianza se gana en cada mensaje. Dar el precio de catálogo o el cupón cuando el cliente PREGUNTA es CORRECTO — NO es falta. Solo penaliza precios/cupones INVENTADOS o equivocados — contrástalos contra los DATOS VERIFICADOS DEL SISTEMA si están incluidos abajo; si NO están incluidos, NO acuses un precio/cupón de inventado (no tienes cómo comprobarlo — asume que viene del catálogo).
4. solo_lo_pedido — Respondió EXACTO lo que preguntó, en 1 a 3 líneas, y TERMINÓ ahí. Si el cliente pidió que le explicara o enseñara (cómo funciona, cómo hacer que dure, cómo se instala), una explicación clara de hasta 6 líneas es CORRECTA y no baja la nota. 1-2 si agregó lo que no pidió (otro producto, accesorios, paneles, Affirm o pagos mensuales, "dígame qué quiere mantener encendido…"), si repitió lo ya dicho o el link sin que lo pidiera, o si cerró con una pregunta o una invitación. Un "Hola" de alguien que ya habló antes se contesta solo con el saludo.
5. cierre_natural — Cierre SIN presión: cuando el cliente dijo que lo quiere o pidió cómo pagar, le dejó el link del MODELO EXACTO como frase. 1-2 si usó urgencia ("aproveche", "quedan pocas"), si insistió, o si ante "no", "no gracias", "lo voy a pensar" o "después" no respetó con una frase corta ("Claro, cuando guste."). Ofrecer Affirm o capturar el contacto cuando dice "lo voy a pensar" es presionar: baja la nota.
6. traspaso_a_tiempo — Pasó a una persona a tiempo: cuando el cliente pidió una persona, se notó molesto o frustrado, o fue post-venta o un caso fuera de lo normal, hizo el traspaso enseguida (sin dar vueltas ni hacerlo repetir). Si no hacía falta traspaso, pon 5. 1-2 si lo retuvo cuando tocaba pasarlo.
7. idioma_tono — Responde 100% en el idioma del cliente, con fraseo nativo natural, y longitud proporcional a la pregunta (corta para preguntas simples).

Además:
- "overall_score": 1-10, tu nota global como coach exigente con las REGLAS DEL DUEÑO. PREMIA respuestas exactas, cortas, correctas y sin presión, con el link cuando el cliente quiso comprar y traspaso a tiempo. PENALIZA extras que no pidió, preguntas al final, repetir, presión, datos inventados y retenerlo cuando tocaba pasar a una persona. Una venta lograda empujando NO merece nota alta.
- "customer_sentiment": cómo terminó el cliente — "contento" | "neutral" | "frustrado".
- "what_worked": 1 oración, lo mejor que hizo Sol (cita o parafrasea).
- "what_failed": 1 oración, la falla más importante ("" si no hubo).
- "missed_opportunity": 1 oración con algo que el cliente PIDIÓ o NECESITABA y Sol no resolvió (un dato, el link cuando quiso comprar, una persona), o null. NO cuentes como oportunidad perdida no haber ofrecido algo que el cliente no pidió.
- "candidate_learnings": 0-2 aprendizajes GENERALIZABLES para mejorar a Sol en TODAS las conversaciones futuras. Cada uno: { "directive": instrucción imperativa en español, máx 200 caracteres, que NO repita ni contradiga las reglas vigentes; "category": "apertura"|"descubrimiento"|"recomendacion"|"objeciones"|"cierre"|"tono"|"general"; "rationale": por qué, máx 120 caracteres; "customer_said": copia EXACTA del mensaje del CLIENTE al que Sol respondió mal; "sol_said": copia EXACTA de la respuesta de SOL (si es larga, copia seguida de una parte); "better_reply": la respuesta corta que Sol debió dar, usando solo datos de las reglas o del chat; "scope": "all" si sirve en cualquier chat${isCuba ? ', "cuba" si solo sirve en chats de la Tienda Cuba' : ', "usa" si solo sirve en la tienda de EE.UU.'} }. Si la conversación no enseña nada nuevo, devuelve []: es lo normal.

- "questions": TODAS las preguntas o pedidos de información del CLIENTE en este chat (revisa cada mensaje del CLIENTE, no solo el último), una por tipo, sin contar el mensaje automático del anuncio ("quiero más información", "quiero el panel solar Waaree para mi familia en Cuba"). Cada una: { "type": uno de los tipos de abajo, "customer_said": copia EXACTA de lo que escribió, "answered": "si" si Sol le dio una respuesta clara y correcta (un "no llegamos" claro cuenta como "si"), "a_medias" si fue incompleta o tardó varios mensajes, "no" si no la respondió }. Decir un lugar cuenta como preguntar si llega ahí: un municipio o provincia de Cuba es entrega_zona; un estado, una dirección en EE.UU., "vivo aquí", "lo necesito aquí" u otro país es entrega_fuera_cuba (si nombra los dos, pon los dos tipos). Si no preguntó nada, [].
  Tipos: ${Object.entries(QUESTION_TYPES).map(([k, v]) => `${k} (${v})`).join('; ')}.

${LEARNING_HARD_CONSTRAINTS}

${groundTruth ? `${groundTruth}\n\n` : ''}Contexto: cliente=${meta.customerName ?? 'desconocido'} · idioma=${meta.language ?? '?'} · canal=${meta.channel ?? 'whatsapp'}

Conversación:
${thread}

Devuelve SOLO JSON válido con esta forma exacta:
{
  "scores": { "calidez_humana": 1-5, "obsesion_cliente": 1-5, "confianza": 1-5, "solo_lo_pedido": 1-5, "cierre_natural": 1-5, "traspaso_a_tiempo": 1-5, "idioma_tono": 1-5 },
  "overall_score": 1-10,
  "customer_sentiment": "contento" | "neutral" | "frustrado",
  "what_worked": "...",
  "what_failed": "...",
  "missed_opportunity": "..." | null,
  "questions": [ { "type": "...", "customer_said": "...", "answered": "si" | "a_medias" | "no" } ],
  "candidate_learnings": [ { "directive": "...", "category": "...", "rationale": "...", "customer_said": "...", "sol_said": "...", "better_reply": "...", "scope": "..." } ]
}
Sin markdown, sin explicación.`;

  try {
    const response = await client.messages.create(
      {
      ...thinkingOff(REVIEW_MODEL),
        model: REVIEW_MODEL,
        max_tokens: 2500,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: REVIEW_TIMEOUT_MS }
    );
    const text = textOf(response);
    const parsed = JSON.parse(cleanJsonText(text)) as Partial<InteractionReview> & {
      scores?: Record<string, unknown>;
    };

    const scores = {} as Record<ReviewDimensionId, number>;
    for (const id of REVIEW_DIMENSION_IDS) {
      scores[id] = clampScore(parsed.scores?.[id], 1, 5, 3);
    }

    const sentiment =
      parsed.customer_sentiment === 'contento' || parsed.customer_sentiment === 'frustrado'
        ? parsed.customer_sentiment
        : 'neutral';

    const candidates = (Array.isArray(parsed.candidate_learnings) ? parsed.candidate_learnings : [])
      .filter(
        (c): c is CandidateLearning =>
          !!c && typeof c.directive === 'string' && c.directive.trim().length > 0
      )
      .map((c) => ({
        directive: c.directive.trim().slice(0, 220),
        category: LEARNING_CATEGORIES.includes(c.category as LearningCategory)
          ? c.category
          : 'general',
        rationale: typeof c.rationale === 'string' ? c.rationale.trim().slice(0, 160) : '',
        customer_said: String(c.customer_said ?? '').trim().slice(0, 600),
        sol_said: String(c.sol_said ?? '').trim().slice(0, 900),
        better_reply: String(c.better_reply ?? '').trim().slice(0, 900),
        scope: (isCuba
          ? c.scope === 'all' ? 'all' : 'cuba'
          : c.scope === 'all' ? 'all' : 'usa') as LearningScope,
      }))
      // No evidence, no lesson: both quotes must exist in this chat.
      .filter((c) => c.better_reply && quoteIsReal(c.customer_said, thread, 'CLIENTE') && quoteIsReal(c.sol_said, thread, 'SOL'))
      .filter((c) => !violatesHardRules(c.directive, c.scope))
      .slice(0, 2);

    const questions = (Array.isArray(parsed.questions) ? parsed.questions : [])
      .filter((q) => q && q.type in QUESTION_TYPES && quoteIsReal(String(q.customer_said ?? ''), thread, 'CLIENTE'))
      .map((q) => ({
        type: q.type,
        customer_said: String(q.customer_said).trim().slice(0, 300),
        answered: (['si', 'a_medias', 'no'].includes(q.answered) ? q.answered : 'a_medias') as Answered,
      }));

    return {
      questions,
      overall_score: clampScore(parsed.overall_score, 1, 10, 5),
      scores,
      customer_sentiment: sentiment,
      what_worked: typeof parsed.what_worked === 'string' ? parsed.what_worked.slice(0, 300) : '',
      what_failed: typeof parsed.what_failed === 'string' ? parsed.what_failed.slice(0, 300) : '',
      missed_opportunity:
        typeof parsed.missed_opportunity === 'string' && parsed.missed_opportunity.trim()
          ? parsed.missed_opportunity.slice(0, 300)
          : null,
      candidate_learnings: candidates,
    };
  } catch (err) {
    console.warn('[reviewInteraction] failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

// ------------------------------------------------------------
// 2) One proposal a day, for the owner to approve. The old step rewrote the
//    whole list of active lessons in one answer and saved nothing on 2026-12-20
//    and 12-21 without leaving a trace. This one only returns an index.
// ------------------------------------------------------------

export type ProposalOutcome =
  | { result: 'proposed'; candidate: CandidateLearning }
  | { result: 'nothing_new' }
  | { result: 'failed'; error: string };

/** Reads the model's {"pick": n|null}. Exported for unit testing. */
export function parsePick(text: string, count: number): number | null {
  // The model may reason before answering, so the LAST {"pick": …} is the answer.
  const answer = [...text.matchAll(/\{\s*"pick"\s*:\s*(null|\d+)\s*\}/g)].pop()?.[1];
  if (answer === undefined) throw new Error(`no pick in: ${text.slice(-200)}`);
  if (answer === 'null') return null;
  const n = Number(answer);
  if (n < 1 || n > count) throw new Error(`pick out of range: ${n} of ${count}`);
  return n - 1;
}

export async function pickProposal(args: {
  candidates: CandidateLearning[];
  /** Every earlier lesson, whatever its status: none is proposed twice. */
  known: Array<Pick<SolLearning, 'directive' | 'status'>>;
  cubaRules: string;
  /** What customers asked lately, most common first. */
  asked: QuestionSummary[];
}): Promise<ProposalOutcome> {
  if (args.candidates.length === 0) return { result: 'nothing_new' };
  const prompt = `Eres el editor del coaching de Sol, agente de ventas por chat de Oiikon. De los candidatos de hoy eliges COMO MÁXIMO UNO para que el dueño lo apruebe.

REGLAS VIGENTES DE SOL:
<reglas>
${SOL_STYLE_RULES}
${args.cubaRules}
${US_BUYER_IN_CUBA_CHAT}
</reglas>

APRENDIZAJES ANTERIORES (activos, rechazados o retirados; no los repitas ni con otras palabras):
${args.known.map((k) => `- [${k.status}] ${k.directive}`).join('\n') || '(ninguno)'}

QUÉ PREGUNTAN LOS CLIENTES (30 días; "sin resolver" = Sol no la respondió bien):
${args.asked.map((q) => `- ${q.label} ${q.chats} chats, ${q.not_answered} sin resolver`).join('\n') || '(sin datos todavía)'}

CANDIDATOS DE HOY:
${args.candidates.map((c, i) => `${i + 1}. [${c.scope}] ${c.directive}\n   Cliente: ${c.customer_said}\n   Sol: ${c.sol_said}\n   Mejor: ${c.better_reply}`).join('\n')}

Descarta el que repita o contradiga las reglas vigentes, el que ya esté resuelto por ellas, el que repita un aprendizaje anterior y el que tenga una respuesta "Mejor" con datos que no están en las reglas ni en el chat. De los que quedan, elige el que más ayude a que un cliente interesado llegue a comprar o reciba su respuesta; a igual utilidad, el que arregla la pregunta que más chats dejan sin resolver. Si no queda ninguno, pick es null.

${LEARNING_HARD_CONSTRAINTS}

Revisa los candidatos en pocas palabras (máximo una línea por candidato) y termina SIEMPRE con esta última línea: { "pick": número del candidato | null }`;
  try {
    const response = await client.messages.create(
      {
        ...thinkingOff(REVIEW_MODEL),
        model: REVIEW_MODEL,
        max_tokens: 1500,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: REVIEW_TIMEOUT_MS }
    );
    const pick = parsePick(textOf(response), args.candidates.length);
    return pick === null ? { result: 'nothing_new' } : { result: 'proposed', candidate: args.candidates[pick] };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error('[pickProposal] failed:', error);
    return { result: 'failed', error };
  }
}

/** Saves a lesson that waits for the owner. Sol does not read it. */
export async function saveProposal(c: CandidateLearning): Promise<string | null> {
  const { error } = await createServiceClient().from('sol_learnings').insert({
    directive: c.directive,
    category: c.category,
    rationale: c.rationale || null,
    status: 'proposed',
    source: 'auto',
    times_reinforced: 1,
    scope: c.scope,
    conversation_id: c.conversation_id ?? null,
    customer_said: c.customer_said,
    sol_said: c.sol_said,
    better_reply: c.better_reply,
  });
  return error ? error.message : null;
}

// ------------------------------------------------------------
// 3) Prompt injection — the block Sol reads on every reply.
// ------------------------------------------------------------

type LearningRow = { directive: string; source: string; scope: LearningScope };
let _learningsCache: { rows: LearningRow[]; fetchedAt: number } | null = null;
const LEARNINGS_CACHE_TTL_MS = 10 * 60 * 1000;

/** Lessons Sol reads in this kind of chat. Exported for unit testing. */
export function learningsFor(rows: LearningRow[], store: 'cuba' | 'usa'): string {
  const mine = rows.filter(
    (r) => (r.scope === 'all' || r.scope === store) && !violatesHardRules(r.directive, r.scope)
  );
  if (!mine.length) return '';
  return [
    '=== COACHING DE VENTAS APRENDIDO (de evaluaciones de conversaciones reales — aplícalo en cada respuesta) ===',
    ...mine.map((r) => `• ${r.directive}`),
  ].join('\n');
}

/**
 * Active (owner-approved) lessons as a prompt block, cached in-module for 10
 * minutes. Fails SOFT: any error returns '' so Sol's reply path is never
 * blocked by the learning loop.
 */
export async function getLearnedBehaviorsBlock(store: 'cuba' | 'usa'): Promise<string> {
  if (!_learningsCache || Date.now() - _learningsCache.fetchedAt >= LEARNINGS_CACHE_TTL_MS) {
    try {
      const { data, error } = await createServiceClient()
        .from('sol_learnings')
        .select('directive, source, scope')
        .eq('status', 'active')
        .order('source', { ascending: false }) // manual first
        .order('times_reinforced', { ascending: false })
        .limit(MAX_ACTIVE_LEARNINGS);
      if (error) throw new Error(error.message);
      _learningsCache = { rows: (data ?? []) as LearningRow[], fetchedAt: Date.now() };
    } catch (err) {
      console.warn('[getLearnedBehaviorsBlock] failed (soft):', err instanceof Error ? err.message : err);
      _learningsCache = { rows: [], fetchedAt: Date.now() };
    }
  }
  return learningsFor(_learningsCache.rows, store);
}

/** Test/ops helper — drop the in-module cache (e.g. right after a change). */
export function invalidateLearningsCache(): void {
  _learningsCache = null;
}
