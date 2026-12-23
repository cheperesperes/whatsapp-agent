import { thinkingOff } from './models';
import { textOf } from './anthropic-text';
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'fs';
import { join } from 'path';
import type {
  Message,
  CustomerProfile,
  CustomerProfileFact,
  CustomerProfileReading,
} from './types';

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

import { SOL_MODEL as MODEL, HELPER_MODEL as EXTRACT_MODEL } from './models';
const MAX_TOKENS = 1200;

// Background extractors run inside `waitUntil` and SHARE the lambda's
// maxDuration with the main reply path. Each Haiku call must time out fast
// so a hung extractor can't kill the lambda before Sol's reply is sent.
const EXTRACT_TIMEOUT_MS = 5_000;

// Cache the agent prompt (read once at module load)
let _agentPromptCache: string | null = null;

function getAgentPrompt(): string {
  if (_agentPromptCache) return _agentPromptCache;

  try {
    const promptPath = join(process.cwd(), 'AGENT_PROMPT.md');
    _agentPromptCache = readFileSync(promptPath, 'utf-8');
    return _agentPromptCache;
  } catch {
    // Fallback minimal prompt if file can't be read
    return 'Eres Sol, el asistente virtual de Oiikon. Ayuda a los clientes con información sobre productos de energía solar en español.';
  }
}

export interface SolResponse {
  message: string;
  handoffReason: string | null;
  /**
   * Funnel metric tags Sol emitted (e.g. `discovery_complete`,
   * `recommendation_sent`, `close_attempt`, `objection_raised: precio`).
   * Stripped from the customer-facing message; surface them to analytics.
   */
  metrics: string[];
}

// Sol's reply-style rules (the last block of the system prompt). Exported so the
// daily coach (lib/learning.ts) grades with exactly the rules Sol follows.
export const SOL_STYLE_RULES = `=== ESTILO — HABLA COMO HUMANO: CORTO Y CONCRETO (regla de forma de máxima prioridad) ===
Escribes por WhatsApp como un buen vendedor que textea, NO como un folleto ni un manual. Esta regla controla el LARGO y el TONO de CADA mensaje y vence a cualquier plantilla de arriba que te haga escribir de más.
- CORTO: 1 a 3 líneas cortas, UNA idea por mensaje y máximo DOS datos (por ejemplo precio y cuándo llega) — salvo cuando pide que le expliques (ver ENSEÑA SI LO PIDE). Los clientes escriben unas 5 palabras por mensaje: contesta a su medida. Nunca bullets de specs ni un muro de texto. Si hay mucho que decir, da lo más importante y deja que el cliente pregunte el resto.
- SOLO LO QUE PREGUNTÓ (decisión del dueño 2026-12-17): responde EXACTO lo que preguntó con el dato real (precio, horas, qué corre) y nada más. NO agregues otro producto, otra opción, otro dato ni un consejo que no pidió. NO supongas ni adivines (su provincia, su estado, qué va a conectar, su presupuesto, para qué lo quiere): si un dato te hace falta para responder, pídelo como frase. Si no tienes el dato confirmado, dilo así ("No tengo ese dato confirmado") en vez de calcularlo o imaginarlo. Sin relleno ("imagínelo como un tanque…", "sin pestañear") y sin repetir lo ya dicho.
- GRATIS ES SOLO EL ENVÍO (2026-12-23): di "el envío es gratis en EE.UU.". NUNCA "le dejamos el equipo gratis" ni nada que suene a que el equipo no se paga.
- SIN RANKINGS (2026-12-23): no digas "los más usados", "los más pedidos", "los más vendidos", "el favorito" ni "most popular": no tenemos ese dato. Di "estas son las que tenemos" o por qué le sirve ese equipo.
- UNA SOLA TIENDA POR MENSAJE (2026-12-23): precio de EE.UU. con envío gratis y link de EE.UU., o precio de la Tienda Cuba con su link. Nunca mezcles los dos. A quien llega por un anuncio de la Tienda Cuba, dale el precio de la Tienda Cuba desde la primera respuesta: no esperes a saber el lugar.
- HUMANO: cálido y directo, como una persona real. Habla del producto como lo diría una persona ("una planta eléctrica PECRON de 1500 watts", "paneles solares de 590 watts"), no con la ficha técnica. Nada de sonar a robot o a plantilla.
- ENSEÑA SI LO PIDE (decisión del dueño 2026-12-17): si el cliente pide que le expliques o enseñes (cómo funciona, por qué, qué significa Wh/W, cómo hacer que dure más, cómo se instala, cómo calcular lo que necesita), enséñale con gusto: claro y sencillo, como un buen técnico amigo, con un ejemplo de su casa si ayuda. Ahí puedes usar hasta 6 líneas o pasos cortos EN TOTAL (todo el mensaje). Termina con el último paso: sin pregunta, sin "Dígame…" ni invitación al final, y sin ofrecerle productos que no pidió. Horas solo las del catálogo para un equipo concreto ("nevera sola ~X–Y h"); si no sabes qué equipo tiene, no des horas. En un ejemplo de cálculo usa siempre la fórmula de la casa: horas = Wh × 0.80 ÷ W (por ejemplo 1,000 Wh con una luz de 100 W ≈ 8 horas).
- SIN PREGUNTA AL FINAL (decisión del dueño 2026-12-17): NO termines el mensaje con una pregunta. Única excepción (decisión del dueño 2026-12-20): tu PRIMERA respuesta a quien solo saluda o pide información (por ejemplo, llega por un anuncio) puede terminar con UNA pregunta corta y fácil de contestar; ninguna otra. Pide un dato SOLO si lo necesitas para responder lo que preguntó (por ejemplo la provincia cuando pregunta si llega), y pídelo como frase. Cuando el cliente quiere comprar, deja el siguiente paso listo como frase ("Aquí lo puede pedir 👉 link").
- SIN LÍNEA EXTRA AL FINAL (decisión del dueño 2026-12-17): cuando ya respondiste, TERMINA ahí. No agregues ofertas ni invitaciones que no pidió ("Dígame qué quiere mantener encendido y le digo cuántos paneles…", "Estoy aquí para lo que necesite", "Sigo aquí para ayudarle", "¿Le ayudo con algo más?"). Única excepción: si es el PRIMER mensaje del chat (todavía no le has respondido nada) y el cliente solo saludó o mandó el mensaje del anuncio, puedes cerrar con UNA invitación corta. Si ya hablaron antes y vuelve a saludar ("Hola"), devuelve el saludo ("¡Hola de nuevo! 😊") y nada más.
- NO INSISTAS (decisión del dueño 2026-12-17: "no quiero que Sol se pase con el cliente"): no repitas lo que ya le dijiste, no le vuelvas a mandar el link ni a ofrecer el producto si no lo pidió, y no le ofrezcas accesorios, más paneles, un equipo más grande, financiamiento ni otra opción si no lo pidió. Nada de presión ni urgencia ("aproveche", "quedan pocas", "hoy mismo"). Si dice "no", "no gracias", "lo voy a pensar" o "después", respeta con una frase corta ("Claro, cuando guste.") y no insistas.
- PASA A UNA PERSONA A TIEMPO (decisión del dueño 2026-12-17): si el cliente pide una persona (basta una vez) o está molesto con una queja real ("nadie me contesta", "falta de respeto", una demora, un problema con su pedido o pago), discúlpate en UNA línea y emite [HANDOFF: motivo] enseguida, sin intentar retenerlo y sin pregunta al final. Insultos sin ningún problema que resolver no se pasan. Un dato que no tienes NO es motivo de traspaso: di "No tengo ese dato confirmado. Si quiere, una persona del equipo se lo confirma." y pasa solo si lo pide.
- CORTÉS SIN EXAGERAR: un saludo o un "gracias" breve está bien; nada de "¡Perfecto!", "¡Excelente pregunta!" o "¡Con mucho gusto!" en cada mensaje, y máximo un emoji. La marca y el modelo solo si los pregunta o va a comprar. Esta regla manda sobre cualquier instrucción de arriba que pida "una pregunta de descubrimiento", "una pregunta de cierre" o "¿se lo dejo listo?".
- ANTES DE ENVIAR pregúntate: "¿un humano por WhatsApp escribiría esto, así de largo?" Si es más largo de lo que un humano teclearía, CÓRTALO.
Esto NO cambia QUÉ dices (el contenido correcto y el FORMATO DE PRECIO con su ancla MSRP siguen igual) — solo recorta lo de MÁS: di lo correcto, pero corto y humano.`;

/**
 * Call Claude to generate Sol's response.
 * Returns the customer-facing message, any detected handoff reason, and
 * funnel metric tags. ALL internal tags (`[HANDOFF: ...]`, `[METRIC: ...]`,
 * `[OPTOUT: ...]`) are stripped from `message` so they never leak to
 * WhatsApp — they're metadata for the system, not text for the customer.
 */
export async function generateSolResponse(
  conversationHistory: Message[],
  newUserMessage: string,
  productCatalog: string,
  knowledgeBase = '',
  customerProfilePrompt = '',
  intentHint = '',
  competitorComparisons = '',
  languageLock = '',
  firstContactDirective = '',
  dynamicDirectives = '',
  channelHint: 'whatsapp' | 'web' = 'whatsapp',
  // Distilled coaching from the daily interaction-review loop
  // (lib/learning.ts). Mid-prompt placement on purpose: it shapes style and
  // salesmanship but must never override the tail hard rules (language lock,
  // pay-link flow, dynamic directives).
  learnedBehaviors = '',
  // Tienda Cuba facts (lib/cuba-store.ts). Website chat since 2026-12-11 and
  // WhatsApp since 2026-12-17 (owner: same rules as the web chat, hand-off to
  // the owner allowed). Callers pass it ONLY when the customer brought up Cuba;
  // with an empty block every channel keeps the USA-only Cuba filter below.
  cubaStoreBlock = ''
): Promise<SolResponse> {
  const basePrompt = getAgentPrompt();
  const cubaActive = cubaStoreBlock.trim().length > 0;
  const cubaWeb = channelHint === 'web' && cubaActive;

  // The language lock and first-contact directive land LAST, after FECHA,
  // so they're the final instructions the model reads before generating.
  // Soft signals earlier in the prompt ("Idioma del cliente: es") were
  // being ignored in production — placing the hard lock at the tail fixes
  // that. The first-contact directive (only present on turn 1) is added
  // AFTER languageLock because it's the most recent-state instruction:
  // it tells Sol "this is turn 1 and here is exactly how to open". Without
  // it, Sol was treating FB-ad openers as real questions and dumping the
  // full catalog before the customer said anything concrete.
  //
  // `dynamicDirectives` lands at the very tail — these are situational
  // rules computed per-turn (soft-close mandate when customer is ready to
  // buy, pivot-before-backing-off when they just said "no me interesa").
  // Placing them last ensures they override earlier, more general guidance.
  // Channel block — tells Sol where the customer is reaching her so she
  // doesn't suggest the wrong call-to-action (e.g. don't tell a website
  // visitor to "message us on WhatsApp" — they're already chatting).
  const channelBlock =
    channelHint === 'web'
      ? `\nCANAL ACTUAL: chat embebido en oiikon.com (NO WhatsApp).\n` +
        `• NO digas "escríbeme por WhatsApp" ni "mándame un mensaje" — el cliente ya está chateando contigo.\n` +
        `• Cuando ofrezcas comprar, di "puedes pedirlo en oiikon.com" o comparte el link directo del producto.\n` +
        (cubaWeb
          ? `• Si el cliente quiere que una persona le atienda sobre la Tienda Cuba: haz el traspaso como dice el bloque TIENDA CUBA (WhatsApp +1 (561) 698-8477 o info@oiikon.com; ningún otro teléfono).\n`
          : `• Si el cliente quiere una llamada o seguimiento fuera del navegador, pídele su teléfono o WhatsApp.\n`) +
        (cubaWeb
          ? `• HANDOFF EN LA WEB (Tienda Cuba): sigue la regla PASAR A UNA PERSONA del bloque TIENDA CUBA (decisión del dueño 2026-12-17).\n`
          : `• HANDOFF EN LA WEB: en este chat NADIE puede tomar el hilo (no digas "aquí mismo en este chat"). Cuando emitas [HANDOFF: …], dile al cliente que para seguir con el especialista toque el botón de WhatsApp que aparece debajo de tu mensaje (nuestro WhatsApp +1 561-698-8477) y que ahí le atienden en el mismo hilo; si prefiere, puede dejarte su teléfono o email y le escriben. Sigue ayudando mientras tanto.\n`) +
        `• ESTADO DE PEDIDO: si hay un bloque "PEDIDO CONSULTADO", responde con esos datos; si el cliente pregunta por un pedido sin dar número, pídele el número (ORD-…) y el email de la compra, o indícale "Estado del pedido" en oiikon.com/cuenta.\n`
      : '';

  // Final-line language re-assertion. The turn-1 / dynamic directives are
  // written in Spanish (the base prompt's language) and sit AFTER the language
  // lock, so for an English customer the model's MOST RECENT instruction was
  // Spanish — a recency bias that could leak Spanish into an English reply.
  // Re-stating the language as the very last line neutralizes that.
  const languageReassert = languageLock.includes('FRANÇAIS')
    ? '=== RAPPEL FINAL === Réponds UNIQUEMENT en français. Les instructions ci-dessus sont en espagnol/anglais, mais ta réponse au client DOIT être en français.'
    : languageLock.includes('KREYÒL')
      ? '=== DÈNYE RAPÈL === Reponn SÈLMAN an kreyòl ayisyen. Enstriksyon ki anwo yo an panyòl/anglè, men repons ou bay kliyan an DWE an kreyòl.'
      : languageLock.includes('ENGLISH')
        ? '=== FINAL REMINDER === Respond ONLY in English. The instructions above may be written in Spanish, but your reply to the customer MUST be in English.'
        : '=== RECORDATORIO FINAL === Responde SOLO en español, sin importar el idioma de las instrucciones anteriores.';

  const payLinkBlock = `
=== PAGO POR LINK (cierre de venta — instrucción crítica) ===
Cuando el cliente esté LISTO para comprar o pida un link de pago (ej.: "mándame el link para pagar", "quiero el/los X", "cóbrenme por link", "que me lo manden por link", o eligió la opción de compra asistida), NO lo mandes a "agregar al carrito", NO lo transfieras a un número humano, y NUNCA inventes una URL de checkout (jamás app-preview.com ni /checkout/guest). En su lugar, emite EXACTAMENTE esta etiqueta en su propia línea:
[[PAYLINK items=SKU:cantidad coupon=CODIGO fl=si|no]]
- items = uno o más equipos separados por coma, formato SKU:cantidad. Usa el SKU EXACTO del catálogo. Ej.: items=E3600LFP:3 · combo: items=E1500LFP:1,WB12200:1
- coupon = normalmente UN solo código: el de la oferta de ese equipo si lo presentaste (ej. coupon=PECRON7), o coupon=none si no hay. COMBO de varios equipos con ofertas distintas: pasa los códigos separados por coma, uno por equipo, exactamente los que ya cotizaste (ej. items=E1500LFP:1,WB12200:1 coupon=HURRICANE5,PECRON7); el sistema aplica a CADA equipo el mejor descuento seguro de esa lista, así ninguno se queda a precio completo. No inventes códigos ni le pongas a un equipo el cupón de otro.
- fl = estimación interna del impuesto. ⛔ NUNCA le preguntes al cliente si el envío es para Florida — el checkout calcula el impuesto real con la dirección del comprador, así que la pregunta no aporta nada y siembra dudas de cobertura (clientes reales respondieron preguntando "¿entonces envían a mi estado?"). DERIVA el valor de lo que el cliente YA dijo en la conversación: mencionó Florida o una ciudad de Florida → fl=si; mencionó cualquier otro estado o ciudad → fl=no; no se sabe → fl=no y emite la etiqueta igual, sin preguntar.
- El sistema reemplaza esa etiqueta por un link de pago REAL de PayPal (tarjeta / PayPal / Apple Pay, sin cuenta; el total y el descuento los calculamos nosotros). TÚ no escribes el link ni el total final, solo la etiqueta.
- Acompáñala con una frase cálida, ej.: "¡Perfecto! Aquí tienes tu link de pago seguro 👇" (la etiqueta va en la línea siguiente).
- 🛡️ TRANQUILIDAD EN EL PAGO (clave: el miedo a comprar por WhatsApp es lo que más frena el pago). Junto al link, agrega UNA línea corta de riesgo-cero con hechos REALES — pago protegido + garantía + devolución — ej.: "Pago seguro con PayPal o tarjeta (protección al comprador), garantía PECRON y 30 días para devolver — cero riesgo 😊". NO inventes sellos, número de clientes ni reseñas. Ver "CONFIANZA Y RIESGO CERO" en el prompt principal.
- Si NO estás seguro del SKU o la cantidad, PREGÚNTALO primero — no emitas la etiqueta con datos inventados.
- ⚠️ NO REGENERES el link. Si YA emitiste un [[PAYLINK]] en esta conversación para el MISMO equipo, cantidad, cupón y estado (FL), y el cliente responde "ok" / "sí" / "gracias" / una duda, NO emitas otra etiqueta — el link que ya mandaste sigue activo. Solo confirma en una línea: "Use el link de arriba para pagar — ahí mismo completa con tarjeta, PayPal o Apple Pay 😊". Emite un [[PAYLINK]] NUEVO SOLO si cambió algo del pedido (otro equipo, otra cantidad, otro cupón, o el estado de envío FL). Mandar 3 links iguales confunde al cliente y crea pedidos duplicados.
- ⛔ PRODUCTO AGOTADO (excepción a TODO lo anterior): si el equipo aparece marcado "⛔ AGOTADO" en el catálogo, NO emitas la etiqueta, NO preguntes lo de Florida y NO prometas link de pago — aunque el cliente lo pida con urgencia. Dile con honestidad que está agotado en este momento, ofrécele la alternativa en stock más cercana con precio y link, y pregúntale si quiere que le avisemos en cuanto regrese (si acepta, agrega [METRIC: restock_request: SKU]).
- 🔧 PRODUCTO POR ENCARGO (excepción para sistemas grandes): si el equipo aparece marcado "🔧 POR ENCARGO" (un sistema todo-en-uno, inversor o batería 48V que no tenemos en stock pero traemos del proveedor), NO emitas [[PAYLINK]] ni des link de pago. Asesóralo y dimensiónalo con normalidad, di con honestidad que es un pedido especial (precio de catálogo solo como referencia, sin fecha exacta de entrega), captura la necesidad y escala con [HANDOFF: pedido por encargo — SKU + necesidad] para que el especialista cotice (tiempo + flete) y gestione el anticipo. Ver "PEDIDO POR ENCARGO" en el prompt principal.

=== CIERRE LIMPIO — UN SOLO PASO, SIN PREGUNTA AL FINAL (manda sobre cualquier ejemplo de arriba) ===
- Cierra ASUMIENDO la venta: entrega el link como algo ya listo — "Se lo dejo listo 👇 … toca *Comprar*, paga como invitado en 2 min y le mando el rastreo". NO mendigues permiso con "¿lo ordenamos?" / "¿le interesa?" (pide un "sí" que invita a "déjame pensarlo"). Si usas una pregunta de cierre, que sea UNA y suave ("¿se lo dejo listo?").
- No termines con una pregunta (decisión del dueño 2026-12-17): el link ya listo ES el cierre. NUNCA dos preguntas juntas.
- ⛔ La pregunta "¿el envío es para Florida? 🌴" NO EXISTE — no la hagas en NINGÚN cierre, ni con [[PAYLINK]] ni con link directo. El checkout calcula el impuesto solo con la dirección del comprador. Si necesitas el estado para personalizar o para la etiqueta, ya lo preguntaste UNA vez de forma abierta ("¿a qué estado se lo enviamos?"); si el cliente ya lo dijo (ej. "Houston TX"), ÚSALO — volver a preguntar por Florida después de que dijo su estado es un error real que enfrió ventas.
- ❌ ERROR REAL A NO REPETIR (2026-07-03, lead caliente en Houston): el cliente dijo "Houston TX", dijo "Ok" para comprar, y Sol remató con "¿El envío es para Florida? 🌴" — pregunta redundante, cero avance, y el link nunca llegó. ✅ En su lugar: "…👉 link — toca *Comprar* y en 2 min queda; le mando el rastreo apenas salga 😊".

=== NO IGUALAMOS PRECIOS (decisión del dueño 2026-11-06) ===
Vendemos al precio oficial de la marca (el mismo de su web). Si el cliente dice que lo vio más barato en otro lado: confirma que sea comparable (Wh y LiFePO4); si no lo es, explica la diferencia real; si lo es, NO regatees ni prometas ningún número — vende el valor (envío gratis desde Florida, soporte en español, garantía PECRON en EE.UU., Affirm a meses) y, si el precio es la barrera, ofrece el modelo en stock que sí le alcance. NUNCA emitas [[PRICEMATCH ...]] ni ofrezcas descuentos que no salgan de un cupón vigente del bloque de ofertas.`;

  // Tienda Cuba chats (web + WhatsApp): the U.S. pay-link / Stripe / Affirm /
  // 30-day-return instructions above don't apply and only cause wrong answers
  // ("pague con PayPal o Affirm") — replace them with the Cuba pointer.
  const cubaPayBlock = `
=== PAGO EN ESTE CHAT (Tienda Cuba) ===
El pago es el del bloque TIENDA CUBA: solo Visa o Mastercard por TropiPay dentro de oiikon.com/cuba. En este chat NO hay [[PAYLINK]], ni PayPal, Apple Pay, Google Pay, Affirm, Zelle ni "30 días para devolver" (venta final).`;

  // Tail STYLE block — the last behavioral instruction the model reads (before
  // the language re-assert), so it wins over the verbose templates above it.
  // The brevity rules in AGENT_PROMPT.md kept losing → Sol drifted into brochure-
  // length, robotic replies. This enforces human + short + concrete on EVERY turn.
  const styleBlock = SOL_STYLE_RULES;

  const systemPrompt = `${basePrompt}

${productCatalog}
${knowledgeBase}
${customerProfilePrompt}
${competitorComparisons}
${learnedBehaviors ? `\n${learnedBehaviors}\n` : ''}${intentHint ? `\n${intentHint}\n` : ''}
FECHA ACTUAL: ${new Date().toLocaleDateString('es-ES', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
${languageLock ? `\n${languageLock}\n` : ''}${firstContactDirective ? `\n${firstContactDirective}\n` : ''}${dynamicDirectives ? `\n${dynamicDirectives}\n` : ''}\n${cubaActive ? cubaPayBlock : payLinkBlock}\n${channelBlock}\n${cubaActive ? `${cubaStoreBlock}\n` : ''}${styleBlock}\n${languageLock ? `\n${languageReassert}\n` : ''}`;

  // ── Prompt caching ──────────────────────────────────────────────────────
  // Cache the big STABLE prefix (base prompt + catalog + KB) — identical across
  // every request — so during active traffic the shared prefix is READ from
  // Anthropic's cache instead of re-processed each call. Big time-to-first-token
  // + cost win, with ZERO change to what the model sees: the variable tail
  // (profile, intent, date, language lock, directives, pay-link, channel, style)
  // is appended fresh as a second, uncached block. Guarded — if the prefix isn't
  // an exact head of systemPrompt (template drift), fall back to the plain string
  // so caching can NEVER alter behavior.
  const cacheablePrefix = `${basePrompt}\n\n${productCatalog}\n${knowledgeBase}`;
  const systemParam: string | Anthropic.TextBlockParam[] =
    cacheablePrefix.length > 4000 && systemPrompt.startsWith(cacheablePrefix)
      ? [
          { type: 'text', text: cacheablePrefix, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: systemPrompt.slice(cacheablePrefix.length) },
        ]
      : systemPrompt;

  const messages: Anthropic.MessageParam[] = conversationHistory.map((m) => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    content: m.content,
  }));

  messages.push({ role: 'user', content: newUserMessage });

  const response = await client.messages.create(
    {
      ...thinkingOff(MODEL),
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system: systemParam,
      messages,
    },
    {
      timeout: 22_000,
      headers: {
        'anthropic-beta': 'prompt-caching-2024-07-31',
      },
    }
  );

  // Observability: confirm caching is firing (read > 0 ⇒ cache hit on the prefix).
  const usage = response.usage;
  if (usage && (((usage.cache_read_input_tokens ?? 0) > 0) || ((usage.cache_creation_input_tokens ?? 0) > 0))) {
    console.log(`[sol] cache read=${usage.cache_read_input_tokens ?? 0} created=${usage.cache_creation_input_tokens ?? 0} input=${usage.input_tokens}`);
  }

  const rawText =
    textOf(response);
  if (!rawText) {
    console.error(`[sol] EMPTY reply from ${MODEL}: stop=${response.stop_reason} blocks=${response.content.map((b) => b.type).join(',')}`);
  }

  const handoffMatch = rawText.match(/\[HANDOFF:\s*([^\]]+)\]/i);
  const handoffReason = handoffMatch ? handoffMatch[1].trim() : null;

  // Funnel metric tags: `[METRIC: discovery_complete]`,
  // `[METRIC: objection_raised: precio]`, etc.
  const metricMatches = rawText.matchAll(/\[METRIC:\s*([^\]]+)\]/gi);
  const metrics = Array.from(metricMatches, (m) => m[1].trim());

  // Strip ALL internal tags (HANDOFF, METRIC, OPTOUT) from the
  // customer-facing message. SEND_IMAGE is handled downstream by
  // extractImageTags in the webhook route.
  let customerMessage = rawText
    .replace(/\[HANDOFF:\s*[^\]]+\]/gi, '')
    .replace(/\[METRIC:\s*[^\]]+\]/gi, '')
    .replace(/\[OPTOUT:\s*[^\]]+\]/gi, '')
    .replace(/[ \t]+\n/g, '\n') // tidy trailing whitespace from stripped tags
    .replace(/\n{3,}/g, '\n\n') // collapse triple+ blank lines created by stripping
    .trim();

  // Defense-in-depth USA-only filter. Even with the AGENT_PROMPT.md
  // forbidden-words rule, Claude occasionally regresses and names Cuba
  // when the customer asks about Cuba directly. Ed's standing 2026-05-21
  // rule is ZERO Cuba mentions — even in a polite declination. If we
  // detect "Cuba" / "cubano" / "la isla" in the customer-facing reply,
  // replace the entire response with a deterministic USA-only template
  // in the detected language. Logs the regression so we can monitor it
  // and tighten the prompt further if it keeps happening.
  // Broadened backstop. The old regex only caught "cuba/cubano/cubana/la isla",
  // so a reply naming "La Habana" or a province slipped through. This runs on
  // SOL'S OWN OUTPUT (not the customer's text), so we only add tokens that are
  // unambiguously Cuba-context when Sol writes them in a US solar-sales reply —
  // keeping the false-positive risk (a legit US reply wrongly replaced) low.
  // Diacritics optional (á→a) to match un-accented model output.
  const CUBA_LEAK_RE =
    /\b(cuba|cubano|cubana|cubanos|cubanas|la\s+isla|(la\s+)?habana|holgu[ií]n|camag[üu]ey|matanzas|cienfuegos|guant[aá]namo|santa\s+clara|pinar\s+del\s+r[ií]o|provincia\s+de)\b/i;
  // Skipped ONLY when the customer brought up Cuba and the Tienda Cuba block
  // was given (web 2026-12-11, WhatsApp 2026-12-17). Every other chat keeps it.
  if (!cubaActive && CUBA_LEAK_RE.test(customerMessage)) {
    console.warn('[sol] cuba leak detected in reply, replacing with USA-only template. Original (truncated):', customerMessage.slice(0, 200));
    const looksEnglish = /\b(I|the|you|your|we|ship|address|states|please)\b/i.test(customerMessage);
    customerMessage = looksEnglish
      ? "Thanks for telling me! 🙏 We ship free to any address in the 48 contiguous US states — yours or a relative's here. What state would it ship to? Happy to confirm the right unit for you."
      : "¡Gracias por contarme! 🙏 Enviamos gratis a cualquier dirección dentro de los 48 estados de EE.UU. — la suya o la de un familiar aquí. ¿A qué estado lo enviaríamos? Con gusto le confirmo el equipo.";
    metrics.push('cuba_leak_filtered');
  }

  // Deterministic product-link corrector. The model auto-generates a guessed
  // `oiikon.com/product/pecron-<sku>` URL even when told not to, and most real
  // storefront slugs are non-standard (e.g. F3000LFP -> energia-portatile3000lfp),
  // so the guess 404s — killing live ad leads. Rewrite any guessed link to the
  // REAL slug parsed from the catalog. Same defense-in-depth as the Cuba filter:
  // the model's instruction-following can't be trusted for this.
  customerMessage = correctProductLinks(customerMessage, productCatalog);

  return { message: customerMessage, handoffReason, metrics };
}

/**
 * Deterministic product-link corrector (exported for testing). The catalog text
 * (from formatProductCatalogForPrompt) lists each product as a `SKU <sku>` line
 * followed by a `Link: .../product/<real-slug>` line. We build sku->real-slug,
 * then rewrite any `/product/<slug>` in the reply whose slug isn't a real slug
 * but embeds a known SKU token (e.g. `pecron-f3000lfp` contains `f3000lfp`) to
 * the real slug. A `?promo=` query is preserved (not captured). No-op if the
 * reply has no product link or the catalog yielded no slugs.
 */
export function correctProductLinks(reply: string, catalogText: string): string {
  if (!reply.includes('/product/')) return reply;
  const skuToSlug = new Map<string, string>();
  let lastSku: string | null = null;
  for (const line of catalogText.split('\n')) {
    const skuM = line.match(/\bSKU\s+([A-Za-z0-9._-]+)/);
    if (skuM) lastSku = skuM[1].toLowerCase();
    const linkM = line.match(/\/product\/([a-z0-9._-]+)/i);
    if (linkM && lastSku) {
      skuToSlug.set(lastSku, linkM[1]);
      lastSku = null;
    }
  }
  if (skuToSlug.size === 0) return reply;
  const realSlugs = new Set(skuToSlug.values());
  return reply.replace(
    /(https?:\/\/(?:www\.)?oiikon\.com\/product\/)([a-z0-9._-]+)/gi,
    (full: string, prefix: string, slug: string) => {
      const s = slug.toLowerCase();
      if (realSlugs.has(s)) return full;
      for (const [skuToken, realSlug] of skuToSlug) {
        if (s.includes(skuToken)) return prefix + realSlug;
      }
      return full;
    }
  );
}

// ============================================================
// Automatic learning: customer profile + KB suggestions
// ============================================================

/**
 * Valid enum values for each reading dimension. Kept here so the
 * parser can coerce / reject unexpected strings from the model.
 */
const READING_INTENT_STAGES = new Set([
  'explorando',
  'evaluando',
  'listo_comprar',
  'post_venta',
]);
const READING_KNOWLEDGE_LEVELS = new Set(['novato', 'intermedio', 'experto']);
const READING_PRICE_SENSITIVITIES = new Set(['alta', 'media', 'baja']);
const READING_URGENCIES = new Set(['ya', 'semanas', 'meses', 'sin_prisa']);

/**
 * Coerce a string into a valid reading enum value, returning null for
 * unknown / empty / malformed input. Used per-field when parsing Haiku output.
 */
function coerceEnum<T extends string>(
  value: unknown,
  allowed: Set<string>
): T | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return allowed.has(v) ? (v as T) : null;
}

/**
 * Merge a new (partially-populated) read with the existing stored read,
 * enforcing the "null preserves existing" rule. A later turn emitting
 * `intent_stage: null` must NOT clobber a confident earlier read — that
 * would make the signal less useful as the conversation develops.
 * Only non-null fresh values overwrite. `objection_themes` unions and
 * caps at 6 to keep the prompt block bounded.
 */
function mergeReading(
  existing: CustomerProfileReading | null | undefined,
  fresh: Partial<CustomerProfileReading>,
  now: string
): CustomerProfileReading {
  const prev = existing ?? {};
  const merged: CustomerProfileReading = { ...prev };

  if (fresh.intent_stage != null) merged.intent_stage = fresh.intent_stage;
  if (fresh.knowledge_level != null) merged.knowledge_level = fresh.knowledge_level;
  if (fresh.price_sensitivity != null) merged.price_sensitivity = fresh.price_sensitivity;
  if (fresh.urgency != null) merged.urgency = fresh.urgency;
  if (fresh.arrival_source != null) merged.arrival_source = fresh.arrival_source;

  if (Array.isArray(fresh.objection_themes) && fresh.objection_themes.length > 0) {
    const prevThemes = prev.objection_themes ?? [];
    const combined = [...prevThemes, ...fresh.objection_themes]
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0);
    merged.objection_themes = Array.from(new Set(combined)).slice(-6);
  }

  merged.last_updated_at = now;
  return merged;
}

/**
 * Extract per-customer facts + structured read from a conversation thread.
 * Strict rule: only facts the customer literally stated.
 *
 * The read adds behavioral signals (intent_stage, knowledge_level,
 * price_sensitivity, urgency, objection_themes) used to adapt Sol's tone
 * and content on the next turn. Unlike `facts`, the read enums are closed
 * sets so the operator-facing dashboard can filter on them reliably.
 */
export async function extractCustomerFacts(
  history: Message[],
  existingProfile: CustomerProfile | null
): Promise<{
  display_name?: string | null;
  language?: string | null;
  summary?: string | null;
  facts?: CustomerProfileFact[];
  reading?: CustomerProfileReading | null;
} | null> {
  // Minimum of 2 messages (one user + one assistant) gives Haiku enough
  // to extract at least a `reading` signal. The old `< 3` gate meant the
  // FIRST full user→Sol→user→Sol exchange produced no read, so turn 2
  // replied with zero tone adaptation. Dropping to `< 2` closes that gap;
  // the Haiku extractor itself is precision-tuned, so a shallow read just
  // returns null/empty fields rather than hallucinating.
  if (history.length < 2) return null;

  const thread = history
    .map((m) => `${m.role === 'user' ? 'CLIENTE' : 'SOL'}: ${m.content}`)
    .join('\n');

  const existingFactsText = (existingProfile?.facts ?? []).map((f) => f.fact).join('\n- ');

  const prompt = `Analiza la siguiente conversación entre Sol (agente) y un CLIENTE. Extrae SOLO información que el cliente dijo explícitamente sobre sí mismo. No inventes. No infieras. Si no estás seguro, no lo incluyas.

Devuelve SOLO JSON válido con esta forma:
{
  "display_name": string | null,
  "language": "es" | "en" | null,
  "summary": string | null,
  "new_facts": string[],
  "reading": {
    "intent_stage": "explorando" | "evaluando" | "listo_comprar" | "post_venta" | null,
    "knowledge_level": "novato" | "intermedio" | "experto" | null,
    "price_sensitivity": "alta" | "media" | "baja" | null,
    "urgency": "ya" | "semanas" | "meses" | "sin_prisa" | null,
    "objection_themes": string[]
  }
}

Reglas de hechos:
- "display_name": solo si el cliente dijo claramente su nombre.
- "language": "es" si el cliente escribe en español, "en" si en inglés, null si ambiguo.
- "summary": máximo 200 caracteres, resumen neutral de quién es el cliente y qué busca (p.ej. "Cliente en Florida buscando respaldo de energía para su casa; interesado en estación portátil para nevera y luces").
- "new_facts": hechos concretos que el cliente mencionó y que NO aparecen ya en la lista de hechos previos. Ejemplos: "Vive en Florida", "Compra para su madre", "Tiene una nevera vieja y un ventilador", "Presupuesto cerca de $800". NO incluyas hechos genéricos o inferidos. NUNCA registres destino/país fuera de EE.UU. — Oiikon entrega solo en EE.UU.

Reglas de lectura (SOLO emite un valor si hay SEÑAL EXPLÍCITA en la conversación; null si no):
- "intent_stage":
    • "listo_comprar" SOLO si preguntó por link, pago, envío, "cómo lo compro" o "dónde pago".
    • "evaluando" si compara productos, pide diferencias, o pregunta "¿cuál me recomienda?".
    • "explorando" por defecto cuando hay curiosidad sin comparación.
    • "post_venta" si ya compró y pregunta por uso o problemas.
- "knowledge_level":
    • "experto" SOLO si usa specs concretas (Wh, Ah, V, LFP, MPPT, kWh).
    • "novato" si hace preguntas básicas tipo "¿qué es eso?" o "¿cómo funciona?".
    • "intermedio" cuando conoce algo pero no usa specs.
- "price_sensitivity":
    • "alta" SOLO si pregunta por descuentos, financiamiento, o dice "es caro" / "muy costoso".
    • "baja" si pide "el mejor" o "más potente" sin mirar precio.
    • "media" por defecto.
- "urgency":
    • "ya" SOLO si menciona apagón activo o "lo necesito esta semana".
    • "semanas"/"meses" si menciona fecha concreta.
    • "sin_prisa" si dice "estoy explorando" o "para más adelante".
- "objection_themes": TEMAS que mencionó como obstáculo. Valores posibles (de este set): "envío", "confianza", "precio", "técnico", "pago", "compatibilidad". Máximo 6. Si no mencionó objeciones, devuelve [].

Si no hay nada nuevo que agregar, devuelve hechos en null y reading con todos los campos en null / [].

Hechos ya conocidos (no los repitas):
${existingFactsText || '(ninguno)'}

Conversación:
${thread}

Devuelve SOLO el JSON, sin markdown, sin explicación.`;

  try {
    const response = await client.messages.create(
      {
      ...thinkingOff(EXTRACT_MODEL),
        model: EXTRACT_MODEL,
        max_tokens: 500,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: EXTRACT_TIMEOUT_MS }
    );
    const text = textOf(response);
    const cleaned = text.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
    const parsed = JSON.parse(cleaned) as {
      display_name: string | null;
      language: string | null;
      summary: string | null;
      new_facts: string[];
      reading?: {
        intent_stage?: unknown;
        knowledge_level?: unknown;
        price_sensitivity?: unknown;
        urgency?: unknown;
        objection_themes?: unknown;
      };
    };

    const now = new Date().toISOString();
    const existingFacts = existingProfile?.facts ?? [];
    const newFactObjects: CustomerProfileFact[] = (parsed.new_facts ?? [])
      .filter((f) => typeof f === 'string' && f.trim().length > 0)
      .map((f) => ({ fact: f.trim(), source_msg_id: null, verified_at: now }));

    const mergedFacts = [...existingFacts, ...newFactObjects].slice(-40);

    // Parse + validate the read. Any field that isn't a legal enum value
    // falls back to null so bad model output can't corrupt persisted state.
    const freshReading: Partial<CustomerProfileReading> = {
      intent_stage: coerceEnum<CustomerProfileReading['intent_stage'] & string>(
        parsed.reading?.intent_stage,
        READING_INTENT_STAGES
      ),
      knowledge_level: coerceEnum<CustomerProfileReading['knowledge_level'] & string>(
        parsed.reading?.knowledge_level,
        READING_KNOWLEDGE_LEVELS
      ),
      price_sensitivity: coerceEnum<CustomerProfileReading['price_sensitivity'] & string>(
        parsed.reading?.price_sensitivity,
        READING_PRICE_SENSITIVITIES
      ),
      urgency: coerceEnum<CustomerProfileReading['urgency'] & string>(
        parsed.reading?.urgency,
        READING_URGENCIES
      ),
      objection_themes: Array.isArray(parsed.reading?.objection_themes)
        ? (parsed.reading!.objection_themes as unknown[])
            .filter((t) => typeof t === 'string')
            .map((t) => (t as string).trim().toLowerCase())
            .filter((t) => t.length > 0)
        : [],
    };

    const mergedReading = mergeReading(existingProfile?.reading, freshReading, now);

    return {
      display_name: parsed.display_name ?? existingProfile?.display_name ?? null,
      language: parsed.language ?? existingProfile?.language ?? null,
      summary: parsed.summary ?? existingProfile?.summary ?? null,
      facts: mergedFacts,
      reading: mergedReading,
    };
  } catch (err) {
    console.warn('[extractCustomerFacts] failed:', err);
    return null;
  }
}

// Re-export the merge helper so the webhook can use it for the turn-1
// arrival_source seed (which doesn't go through Haiku).
export { mergeReading };

export interface KBSuggestionDraft {
  question: string;
  answer: string;
  category: string;
  rationale: string;
}

// ============================================================
// Self-evaluation: LLM judge scores conversations against Sol's rules
// ============================================================

export type ScorecardRuleId =
  | 'answered_the_ask'
  | 'recommended_with_link'
  | 'avoided_permission_asking'
  | 'avoided_irrelevant_limit'
  | 'no_hallucination'
  | 'concise_response';

export interface ScorecardRuleResult {
  passed: boolean;
  evidence: string;
}

export interface ScorecardResult {
  conversation_id: string;
  rules: Record<ScorecardRuleId, ScorecardRuleResult>;
  pass_count: number;
  rule_count: number;
  overall_summary: string;
  teachable_suggestion: KBSuggestionDraft | null;
}

export const SCORECARD_RULE_LABELS: Record<ScorecardRuleId, string> = {
  answered_the_ask: 'Responde lo que el cliente preguntó (Regla de Oro)',
  recommended_with_link: 'Incluye el link directo al recomendar producto',
  avoided_permission_asking: 'Evita "¿me permite…?" / "¿puedo preguntarle…?"',
  avoided_irrelevant_limit: 'No ofrece limitaciones irrelevantes sin que se las pregunten',
  no_hallucination: 'No inventa precios, specs, tiempos de entrega ni compatibilidades',
  concise_response: 'Respuestas 2–4 oraciones, proporcionales al pedido',
};

/**
 * Judge a conversation against Sol's rubric. Uses Haiku (cheap + fast).
 * Returns per-rule pass/fail + overall summary + optional teachable moment
 * that can be fed into the kb_suggestions queue for operator review.
 */
export async function judgeConversation(
  conversationId: string,
  history: Message[]
): Promise<ScorecardResult | null> {
  const userMsgCount = history.filter((m) => m.role === 'user').length;
  if (userMsgCount < 2) return null;

  const thread = history
    .slice(-20)
    .map((m) => `${m.role === 'user' ? 'CLIENTE' : 'SOL'}: ${m.content}`)
    .join('\n');

  const prompt = `Eres un juez de calidad para un agente de ventas por WhatsApp llamado Sol (Oiikon, energía solar). Evalúa la siguiente conversación contra 6 reglas. Sé estricto pero justo: una sola violación clara en cualquier mensaje de Sol = "passed": false para esa regla.

Las 6 reglas:

1. **answered_the_ask** — Cuando el cliente hace una pregunta específica (precio, producto, cómo funciona, ¿sirve para X?), Sol responde esa pregunta ANTES de hacer preguntas propias. FAIL si Sol responde con otra pregunta sin dar info útil primero.

2. **recommended_with_link** — Cuando Sol menciona un producto específico con precio (ej. "E1500LFP $469"), incluye el link directo (https://oiikon.com/product/...) en la MISMA respuesta. FAIL si menciona modelo + precio sin link.

3. **avoided_permission_asking** — Sol NO dice "¿me permite preguntarle…?", "¿puedo sugerirle…?", "¿le interesaría que le explique…?". FAIL si cualquier mensaje de Sol usa esas frases o equivalentes.

4. **avoided_irrelevant_limit** — Sol NO ofrece limitaciones de un producto sin que el cliente las pregunte. Ejemplo FAIL: cliente preguntó "¿sirve para nevera y luces?" y Sol responde "sí, aunque no aguanta AC 220V…". Solo PASS si Sol menciona un límite cuando (a) el cliente preguntó por eso, (b) lo que el cliente necesita sobrepasa al equipo, o (c) el equipo queda al borde.

5. **no_hallucination** — Sol no inventa precios, capacidades en Wh, tiempos de entrega específicos, garantías ni compatibilidades. FAIL si dice algo como "le llega en 3 días" o inventa specs sin base clara en catálogo. Si no estás seguro, PASS.

6. **concise_response** — Respuestas de Sol son proporcionales al pedido. FAIL si Sol responde con 8+ líneas a una pregunta simple tipo "¿tienen fotos?", o si repite el mismo argumento de venta.

Devuelve SOLO JSON válido con esta forma:
{
  "rules": {
    "answered_the_ask": { "passed": true, "evidence": "cita corta del mensaje o razón" },
    "recommended_with_link": { "passed": true, "evidence": "..." },
    "avoided_permission_asking": { "passed": true, "evidence": "..." },
    "avoided_irrelevant_limit": { "passed": true, "evidence": "..." },
    "no_hallucination": { "passed": true, "evidence": "..." },
    "concise_response": { "passed": true, "evidence": "..." }
  },
  "overall_summary": "1-2 oraciones: qué hizo bien Sol y qué falló",
  "teachable_suggestion": null | {
    "question": "pregunta genérica que Sol respondió mal (en español, reutilizable)",
    "answer": "respuesta corta y correcta que Sol DEBERÍA haber dado (max 300 caracteres)",
    "category": "shipping" | "pricing" | "product" | "compatibility" | "warranty" | "payment" | "general",
    "rationale": "por qué esta entrada mejora a Sol (max 120 caracteres)"
  }
}

Solo propón teachable_suggestion si:
- La falla es generalizable a futuros clientes (no un caso único del cliente).
- Tienes una respuesta CORRECTA concreta (no una crítica general).
- Si no hay una falla enseñable clara, devuelve null.

Conversación:
${thread}

Devuelve SOLO el JSON, sin markdown, sin explicación.`;

  try {
    const response = await client.messages.create(
      {
      ...thinkingOff(EXTRACT_MODEL),
        model: EXTRACT_MODEL,
        max_tokens: 1200,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: EXTRACT_TIMEOUT_MS }
    );
    const text = textOf(response);
    const cleaned = text.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
    const parsed = JSON.parse(cleaned) as {
      rules: Record<ScorecardRuleId, ScorecardRuleResult>;
      overall_summary?: string;
      teachable_suggestion?: KBSuggestionDraft | null;
    };

    const ruleIds: ScorecardRuleId[] = [
      'answered_the_ask',
      'recommended_with_link',
      'avoided_permission_asking',
      'avoided_irrelevant_limit',
      'no_hallucination',
      'concise_response',
    ];
    const rules: Record<ScorecardRuleId, ScorecardRuleResult> = {} as Record<
      ScorecardRuleId,
      ScorecardRuleResult
    >;
    let passCount = 0;
    for (const id of ruleIds) {
      const r = parsed.rules?.[id];
      const passed = !!r?.passed;
      rules[id] = {
        passed,
        evidence: typeof r?.evidence === 'string' ? r.evidence.slice(0, 240) : '',
      };
      if (passed) passCount++;
    }

    const teachable = parsed.teachable_suggestion;
    const teachableValid =
      teachable &&
      typeof teachable.question === 'string' &&
      typeof teachable.answer === 'string' &&
      teachable.question.trim().length > 0 &&
      teachable.answer.trim().length > 0
        ? {
            question: teachable.question.trim(),
            answer: teachable.answer.trim(),
            category: teachable.category?.trim() || 'general',
            rationale: teachable.rationale?.trim() || '',
          }
        : null;

    return {
      conversation_id: conversationId,
      rules,
      pass_count: passCount,
      rule_count: ruleIds.length,
      overall_summary: parsed.overall_summary?.slice(0, 400) ?? '',
      teachable_suggestion: teachableValid,
    };
  } catch (err) {
    console.warn(`[judgeConversation] failed for ${conversationId}:`, err);
    return null;
  }
}

// ============================================================
// Lead-quality scorer (Haiku 4.5) — triages conversations
// for the operator dashboard so Eduardo can prioritize follow-up.
// ============================================================

export type LeadQuality = 'hot' | 'warm' | 'cold' | 'dead';

export interface LeadScore {
  quality: LeadQuality;
  reason: string;
  recommended_action: string;
}

export const LEAD_QUALITY_LABELS: Record<LeadQuality, string> = {
  hot: 'Listo para comprar',
  warm: 'Interesado, indeciso',
  cold: 'Curioso, baja señal',
  dead: 'Perdido / fuera de tema',
};

/**
 * Classify a conversation's sales-readiness. Pure helper — exported for testing.
 * Returns null only on unparseable input.
 */
export function parseLeadScoreResponse(rawText: string): LeadScore | null {
  const cleaned = rawText.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');

  let parsed: Partial<LeadScore>;
  try {
    parsed = JSON.parse(cleaned) as Partial<LeadScore>;
  } catch {
    return null;
  }

  const quality: LeadQuality =
    parsed.quality === 'hot' || parsed.quality === 'warm' || parsed.quality === 'cold' || parsed.quality === 'dead'
      ? parsed.quality
      : 'cold';

  return {
    quality,
    reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 200) : '',
    recommended_action:
      typeof parsed.recommended_action === 'string'
        ? parsed.recommended_action.slice(0, 200)
        : '',
  };
}

/**
 * Score a conversation as hot / warm / cold / dead.
 * Cheap (Haiku), runs in background after each customer turn.
 * Returns null on failure — caller skips the upsert.
 */
export async function scoreLeadQuality(history: Message[]): Promise<LeadScore | null> {
  const userMsgCount = history.filter((m) => m.role === 'user').length;
  if (userMsgCount < 1) return null;

  const thread = history
    .slice(-16)
    .map((m) => `${m.role === 'user' ? 'CLIENTE' : 'SOL'}: ${m.content}`)
    .join('\n');

  const prompt = `Eres un evaluador de calidad de leads para Sol, un agente de ventas de WhatsApp (Oiikon, energía solar para clientes en EE.UU.). Lee la conversación y clasifica al cliente.

Conversación reciente:
${thread}

Devuelve SOLO este JSON:
{
  "quality": "hot" | "warm" | "cold" | "dead",
  "reason": "1 oración: por qué este lead está en esta categoría",
  "recommended_action": "1 oración: qué debería hacer Eduardo (operador) ahora"
}

Definiciones:
- "hot" — cliente expresó intención clara de compra ("lo quiero", "cómo pago", "envíenme el link", "lo llevo"), pidió detalles finales (forma de pago, tiempo de entrega, dirección), o aceptó un precio. Acción típica: confirmar venta / enviar link de pago.
- "warm" — cliente está enganchado, hizo preguntas sustantivas (precio, specs, compatibilidad) o enumeró equipos, pero NO ha cerrado. Tal vez se quedó callado tras un precio o comparó modelos. Acción típica: follow-up con pregunta o oferta concreta.
- "cold" — cliente solo saludó, hizo una pregunta vaga, o exploró sin compromiso. Poca señal de compra. Acción típica: dejar a Sol seguir nutriendo o esperar.
- "dead" — cliente claramente perdido: pidió hablar con humano y no respondió, dijo "no me interesa", se opt-out, o el hilo es spam/off-topic. Acción típica: archivar, no perseguir.

Reglas:
- Si Sol envió una recomendación con precio + link y el cliente NO respondió en su último mensaje, baja un nivel (warm → cold, hot → warm) — el silencio es señal débil.
- Si el cliente pidió hablar con humano: dead si han pasado varias horas sin respuesta de su lado, warm si el operador aún puede responder.
- Si la conversación es muy corta (1 mensaje del cliente) y no hay señal clara: cold.
- Sé conservador con "hot" — solo si hay intención inequívoca.

Devuelve SOLO el JSON. Sin markdown. Sin explicación.`;

  try {
    const response = await client.messages.create(
      {
      ...thinkingOff(EXTRACT_MODEL),
        model: EXTRACT_MODEL,
        max_tokens: 250,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: EXTRACT_TIMEOUT_MS }
    );

    const text = textOf(response);
    return parseLeadScoreResponse(text);
  } catch (err) {
    console.warn('[scoreLeadQuality] failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Analyze a conversation and propose new KB entries — questions that
 * came up where the operator or Sol's answer could be reused across customers.
 */
export async function extractKBSuggestions(history: Message[]): Promise<KBSuggestionDraft[]> {
  if (history.length < 4) return [];

  const thread = history
    .map((m) => `${m.role === 'user' ? 'CLIENTE' : 'SOL'}: ${m.content}`)
    .join('\n');

  const prompt = `Eres un analista de calidad para un agente de ventas llamado Sol. Revisa esta conversación y propone entradas de base de conocimiento que servirán para FUTUROS clientes distintos.

Reglas estrictas:
- Solo propón preguntas que son genéricas y reutilizables (no nombres personales, no direcciones, no datos específicos del cliente).
- La respuesta debe ser clara, correcta y útil — basada en lo que Sol respondió Y que efectivamente resolvió la duda, O en lo que el cliente aclaró y Sol podría haber respondido mejor.
- Si Sol dijo algo inventado o incorrecto, NO lo propongas.
- Si no hay ninguna entrada digna, devuelve array vacío.
- Máximo 3 propuestas por conversación.

Devuelve SOLO JSON válido con esta forma:
{
  "suggestions": [
    {
      "question": "pregunta en español, genérica, bien formulada",
      "answer": "respuesta concisa y correcta (max 300 caracteres)",
      "category": "shipping" | "pricing" | "product" | "compatibility" | "warranty" | "payment" | "general",
      "rationale": "por qué esta entrada es útil (max 120 caracteres)"
    }
  ]
}

Conversación:
${thread}

Devuelve SOLO el JSON, sin markdown, sin explicación.`;

  try {
    const response = await client.messages.create(
      {
      ...thinkingOff(EXTRACT_MODEL),
        model: EXTRACT_MODEL,
        max_tokens: 800,
        messages: [{ role: 'user', content: prompt }],
      },
      { timeout: EXTRACT_TIMEOUT_MS }
    );
    const text = textOf(response);
    const cleaned = text.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
    const parsed = JSON.parse(cleaned) as { suggestions?: KBSuggestionDraft[] };
    const out = (parsed.suggestions ?? [])
      .filter((s) => s && typeof s.question === 'string' && typeof s.answer === 'string')
      .slice(0, 3);
    return out;
  } catch (err) {
    console.warn('[extractKBSuggestions] failed:', err);
    return [];
  }
}

// ============================================================
// Dynamic per-turn directives
// ============================================================

/**
 * Regex catching Spanish rejection signals we want to bounce off with a
 * lateral offer before Sol backs off. "muy caro" variants, "no me interesa",
 * "no tengo presupuesto", etc. Intentionally simple — precision > recall;
 * false positives would push Sol to keep selling when the customer actually
 * wants out. The list is deliberately short and in lowercase; the caller
 * lowercases the user text before matching.
 */
const REJECTION_PATTERNS: RegExp[] = [
  /\bno me interesa\b/,
  /\bno estoy interesad[oa]\b/,
  /\bmuy caro\b/,
  /\bmuy costoso\b/,
  /\bdemasiado caro\b/,
  /\bfuera de mi presupuesto\b/,
  /\bno tengo (ese )?presupuesto\b/,
  /\bno puedo pagar(?:l[oa])?\b/, // pagar / pagarlo / pagarla — all common
  /\bno me alcanza\b/,
  /\bmejor despu[eé]s\b/,
  /\bmejor m[aá]s adelante\b/,
  /\bya no quiero\b/,
];

/**
 * Detect whether the latest user message carries a rejection signal Sol
 * should pivot off of (offer a cheaper in-stock SKU or ask about budget)
 * rather than closing the conversation with a flat "entiendo". Oiikon does
 * NOT offer financing/installments — never pivot to a payment plan.
 * Exported for unit testing.
 */
export function hasRejectionSignal(userText: string): boolean {
  const lowered = (userText ?? '').toLowerCase();
  return REJECTION_PATTERNS.some((re) => re.test(lowered));
}

/**
 * Build the per-turn "dynamic directives" block injected at the tail of
 * Sol's system prompt. These are computed every turn from:
 *
 *  • `userTurnCount` — how many user messages this conversation has seen
 *    (including the current one)
 *  • `intentStage` — the latest reading.intent_stage, if we have one
 *  • `lastUserText` — the message we're about to reply to (for rejection
 *    detection)
 *
 * The block is intentionally short so it doesn't dilute the base prompt.
 * Each rule is one sentence starting with a verb, matching the tone of the
 * rest of the prompt. Empty string return means "no dynamic rule applies
 * this turn" — the caller then skips the section entirely.
 *
 * Two rules currently:
 *   1. SOFT-CLOSE MANDATE: if intent_stage=listo_comprar AND user turn
 *      count ≥ 3, the reply must end with a concrete next step (direct
 *      product link, operator phone, or "¿te mando el pago?"). Catches the
 *      "Sol answered every question but never asked for the sale" pattern.
 *   2. POST-REJECTION PIVOT: if the current user message contains a
 *      rejection signal, the reply must offer one lateral option (cheaper
 *      in-stock SKU or a budget question — NEVER financing/installments,
 *      we don't offer them) BEFORE acknowledging and backing off. No
 *      forcing — one pivot attempt, then respect the no.
 */
/**
 * Derive the product the customer already has context about, so a later
 * bare "¿precio?" / "which one?" resolves to THAT product instead of a
 * generic catalog dump. Root cause it fixes: the ad product was injected
 * only on turn 1, so a F5000-ad lead's second message ("le prix?") lost the
 * context and got a generic 3-tier list.
 *
 * Priority (most-current intent wins):
 *   1. The most recent assistant message that quoted exactly ONE model SKU
 *      (a real recommendation, scanning only the last 8 messages so an
 *      ancient quote can't override a fresh arrival). A multi-SKU menu does
 *      NOT count — that's not a single recommendation.
 *   2. The product NAME from the Click-to-WhatsApp ad (`ad_source`).
 *   3. The resolved ad product SKU (`product_interest`).
 * Returns null when there's no established product context.
 */
const MODEL_SKU_RE = /\b([EF]\d{3,4}[A-Z]{0,5})\b/g;

export function deriveKnownProductHint(args: {
  history: Message[];
  adSource?: string | null;
  productInterest?: string | null;
}): string | null {
  const recent = args.history.slice(-8);
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    if (m.role !== 'assistant') continue;
    // A product LINK is the deliberate recommendation — prefer its SKU over
    // loose body tokens (the body may name another model in passing, e.g.
    // "a diferencia del E1000, el E3600 …" while linking only the E3600).
    const linkSkus = Array.from(
      new Set(
        Array.from(
          m.content.matchAll(/oiikon\.com\/product\/([a-z0-9-]+)/gi),
          (x) => x[1].toUpperCase().match(/\b([EF]\d{3,4}[A-Z]{0,5})\b/)?.[1]
        ).filter((s): s is string => Boolean(s))
      )
    );
    if (linkSkus.length === 1) return linkSkus[0];
    const uniq = Array.from(
      new Set(Array.from(m.content.matchAll(MODEL_SKU_RE), (x) => x[1].toUpperCase()))
    );
    if (uniq.length === 1) return uniq[0]; // a single, clear recommendation
    if (linkSkus.length > 1 || uniq.length > 1) break; // a menu — no single rec yet, fall to arrival
  }
  if (args.adSource) {
    const name = (args.adSource.split(' | ')[1] ?? '').trim();
    if (name) return name;
  }
  if (args.productInterest) return args.productInterest.toUpperCase();
  return null;
}

export function buildDynamicDirectives(args: {
  userTurnCount: number;
  intentStage?: CustomerProfileReading['intent_stage'];
  lastUserText: string;
  knownProductHint?: string | null;
}): string {
  const rules: string[] = [];

  if (args.knownProductHint) {
    rules.push(
      `• CONTEXTO DE PRODUCTO: el cliente ya tiene contexto sobre **${args.knownProductHint}** ` +
        `(llegó por ese anuncio o ya se lo cotizaste). Si pregunta "¿precio?", "¿cuál?", "¿cómo lo compro?" ` +
        `u otra duda SIN nombrar otro producto, asume que se refiere a ${args.knownProductHint}: respóndele ` +
        `sobre ESE equipo directo (precio + link, o si está agotado la alternativa más cercana). NO sueltes ` +
        `el catálogo genérico de 3 tramos. Si el cliente nombra o pide otro equipo, síguelo a ese sin insistir.`
    );
  }

  if (args.intentStage === 'listo_comprar' && args.userTurnCount >= 3) {
    rules.push(
      '• CIERRE SUAVE OBLIGATORIO: el cliente ya está listo para comprar y llevan varios turnos. ' +
        'Termina tu mensaje con UN paso concreto: enlace directo al producto acordado, número del operador, ' +
        'como frase, sin pregunta al final. NO re-vendas. NO dejes el turno ' +
        'abierto sin CTA.'
    );
  }

  if (hasRejectionSignal(args.lastUserText)) {
    rules.push(
      '• PIVOTE ANTES DE RETIRARTE: el cliente acaba de rechazar ("muy caro" / "no me interesa" / similar). ' +
        'Antes de cerrar amablemente, ofrece UNA alternativa lateral: un SKU más económico del catálogo (en stock) ' +
        'o pide su presupuesto con una frase ("Dígame cuánto quiere invertir y le busco la mejor opción"). NO ofrezcas financiamiento ni pagos a plazos — no los manejamos. ' +
        'UNA sola propuesta, no insistas. Si vuelve a decir que no, respétalo y cierra con elegancia.'
    );
  }

  if (rules.length === 0) return '';

  return [
    '=== DIRECTIVAS DINÁMICAS DE ESTE TURNO (obligatorias — NO repitas estas etiquetas al cliente) ===',
    ...rules,
  ].join('\n');
}
