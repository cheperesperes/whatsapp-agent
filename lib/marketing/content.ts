import Anthropic from '@anthropic-ai/sdk';
import { selectBestOffer, type Offer } from '@/lib/supabase';

export interface GeneratedContent {
  daily_theme: string;
  product_sku: string;
  facebook_post: string;
  instagram_caption: string;
  google_ad_headlines: string[]; // 3 headlines, max 30 chars each
  google_ad_descriptions: string[]; // 2 descriptions, max 90 chars each
  youtube_title: string;
  youtube_script: string; // 150-200 words, 60-90 sec at normal pace
  youtube_description: string;
  youtube_tags: string[];
}

interface Product {
  sku: string;
  name: string;
  category: string;
  brand?: string | null;
  battery_capacity_wh?: number | null;
  battery_capacity_ah?: number | null;
  output_watts?: number | null;
  sell_price?: number | null;
  original_price?: number | null;
  discount_percentage?: number | null;
  ideal_for?: string | null;
  // Real product page (slug URL, in the post's language). Set by the caller.
  url?: string | null;
}

function pickDailyProduct(products: Product[], forDate?: string | null): Product {
  const inStock = products.filter((p) => p.sku);
  if (inStock.length === 0) return products[0];
  // Rotate by the CAMPAIGN's day so each day features a different product — a week
  // prepared in one sitting must not feature the same product four times.
  const t = forDate ? Date.parse(`${forDate}T12:00:00Z`) : NaN;
  const dayOfYear = Math.floor((Number.isFinite(t) ? t : Date.now()) / 86400000);
  return inStock[dayOfYear % inStock.length];
}

export type MarketingCategory =
  | 'educacion'
  | 'tips'
  | 'instalacion'
  | 'baterias'
  | 'apagones'
  | 'familia'
  | 'producto'
  | 'oferta';

export type ContentLanguage = 'es' | 'en' | 'bilingual';

export const CATEGORIES: Array<{ value: MarketingCategory; label: string; angle: string }> = [
  { value: 'producto', label: '🔌 Producto', angle: 'Destaca un producto específico (specs, precio, beneficio concreto).' },
  { value: 'oferta', label: '🏷️ Oferta', angle: 'Post de OFERTA directa: destaca el descuento/cupón REAL y vigente y cómo canjearlo en oiikon.com. Lidera con el ahorro. Solo datos reales — sin urgencia falsa.' },
  { value: 'educacion', label: '📚 Educación', angle: 'Educa sobre energía solar básica — qué es Wh, cómo funciona, por qué LiFePO4. Informativo, no vendedor.' },
  { value: 'tips', label: '💡 Tips', angle: 'Consejos prácticos: cómo ahorrar energía, qué cargar primero en apagón, mantenimiento del equipo.' },
  { value: 'instalacion', label: '🔧 Instalación', angle: 'Cómo conectar paneles, cómo recargar con solar, montaje en hogar. Práctico pero sin riesgo eléctrico.' },
  { value: 'baterias', label: '🔋 Baterías', angle: 'Foco en la batería LiFePO4: ciclos de vida, seguridad vs baterías de plomo, expansión con baterías externas.' },
  { value: 'apagones', label: '⚡ Apagones', angle: 'Apagones en EE.UU. — huracanes en FL/TX, ice storms, wildfires CA, grid failures: cómo preparar el hogar y mantener lo esencial funcionando.' },
  { value: 'familia', label: '🏠 Hogar', angle: 'Historia humana en EE.UU. para CUALQUIER hogar — cómo el respaldo de energía mantiene lo esencial en un apagón largo o huracán: nevera, equipos médicos, comunicación. No asumas un destinatario "familiar"; sirve a personas solas, parejas, RVeros y dueños de negocio por igual.' },
];

export async function generateMarketingContent(
  researchBrief: string,
  products: Product[],
  category?: MarketingCategory | null,
  options?: {
    productSku?: string | null;
    guidance?: string | null;
    language?: ContentLanguage;
    // Learn-before-generate: recent posts to AVOID repeating, top posts to emulate.
    recent?: Array<{ theme: string; hook: string; category: string | null }>;
    top?: Array<{ theme: string; hook: string; score: number }>;
    // Margin-safe coupon validation: presentable offers + per-SKU cost (cost is
    // used ONLY server-side to gate margin — never goes into the prompt).
    offers?: Offer[];
    costBySku?: Record<string, number>;
    // Operator-chosen coupon (the 🏷️ Oferta angle). Still passes the same
    // margin/min-order/brand gate as the auto-pick — never bypasses margin.
    couponCode?: string | null;
    // The date the post is FOR (YYYY-MM-DD) — drives the product rotation.
    forDate?: string | null;
    // Product-free post (educational / community): no product, no price, no
    // coupon, no product link. Used when the sellable catalog is empty or too
    // thin to feature the same product every day (owner 2026-12-14).
    noProduct?: boolean;
  }
): Promise<GeneratedContent> {
  const language: ContentLanguage = options?.language ?? 'es';
  const requestedSku = options?.productSku?.toUpperCase() ?? null;
  const matched = requestedSku
    ? products.find((p) => p.sku.toUpperCase() === requestedSku)
    : null;
  const product: Product | null = options?.noProduct
    ? null
    : matched ?? pickDailyProduct(products, options?.forDate);
  const categoryEntry = category ? CATEGORIES.find((c) => c.value === category) : null;
  const categoryBrief = categoryEntry
    ? `\nCATEGORÍA DE HOY: ${categoryEntry.label}\nÁngulo específico: ${categoryEntry.angle}\n`
    : '';
  const guidanceText = options?.guidance?.trim() ?? '';
  const guidanceBrief = guidanceText
    ? `\nGUÍA ADICIONAL DEL OPERADOR (alta prioridad — respétala salvo que choque con el código de conducta):\n"""${guidanceText}"""\n`
    : '';

  // ── Learn-before-generate ────────────────────────────────────────────────
  // Show the model our recent posts (so it does NOT repeat them) and our
  // best-performing posts (so it emulates what actually engaged our audience).
  const recent = options?.recent ?? [];
  const top = options?.top ?? [];
  // Deterministic anti-repeat: if the most recent post opened with a question
  // (engagement format), force a conversion-path format today. Sep 3–8 2026 the
  // model produced five paraphrases of the same "¿qué encenderías…?" question in
  // a row — the prompt can't be trusted to self-diversify, so we gate it here.
  const lastWasEngagement = /[¿?]/.test(recent[0]?.hook ?? '');
  const learningBlock = recent.length
    ? `\n═══════════════════════════════════════════════════════════════════════════════
APRENDE DE NUESTRO HISTORIAL
═══════════════════════════════════════════════════════════════════════════════
HISTORIAL RECIENTE — NO repitas estos temas ni estos ganchos. Usa un ÁNGULO y un
GANCHO claramente distintos a TODOS los de abajo (varía también el formato):
${recent.map((r) => `• [${r.category ?? '—'}] ${r.theme}${r.hook ? ` — "${r.hook}"` : ''}`).join('\n')}
${top.length ? `\nLO QUE MÁS ENGAGEMENT GENERÓ CON NUESTRA AUDIENCIA (emula el ESTILO y el FORMATO, no las palabras):\n${top.map((t) => `• ${t.theme}${t.hook ? ` — "${t.hook}"` : ''}`).join('\n')}\n` : ''}`
    : '';

  // ── Format menu ──────────────────────────────────────────────────────────
  // The 🏷️ Oferta angle FORCES a sales/offer post (overrides the 70/30 menu);
  // every other angle keeps the engagement-first 70/30 mix.
  const isOfferAngle = category === 'oferta';
  const formatBlock = isOfferAngle
    ? `\n═══════════════════════════════════════════════════════════════════════════════
ENFOQUE DE HOY — OFERTA (post de venta directa)
═══════════════════════════════════════════════════════════════════════════════
Hoy SÍ es un post de OFERTA (no engagement). Lidera con el VALOR y el AHORRO:
• Incluye el precio (SOLO el de PRODUCTO DEL DÍA). Si hay un CUPÓN validado abajo,
  menciónalo con su CÓDIGO EXACTO y di claramente que se usa al pagar en oiikon.com.
• CTA fuerte y claro (link al producto + WhatsApp).
• Tono cálido y honesto. PROHIBIDA la urgencia falsa: nada de "solo hoy",
  "últimas unidades", "última oportunidad", contadores ni escasez inventada. Una
  fecha de validez REAL puede mencionarse de forma factual ("válido hasta …").
`
    : `\n═══════════════════════════════════════════════════════════════════════════════
ENFOQUE DE HOY — ENGAGEMENT PRIMERO (mezcla 70/30)
═══════════════════════════════════════════════════════════════════════════════
La MAYORÍA de los posts deben CONSTRUIR COMUNIDAD (comentarios, compartidos,
guardados), NO vender duro. Solo ~30% son ofertas. Elige UN formato para hoy,
DISTINTO al de los posts recientes de arriba:${lastWasEngagement ? `
⛔ EL POST MÁS RECIENTE FUE DE ENGAGEMENT (abrió con una pregunta). HOY NO puede ser
otra pregunta ni encuesta: elige Explicación simple, Checklist, Mito vs realidad,
Historia u Oferta, e incluye una VÍA DE CONVERSIÓN (producto + precio exacto + CTA
claro). PROHIBIDO abrir con "¿".` : ''}
• Pregunta / encuesta — pide opinión sobre una situación concreta del hogar (NUNCA la misma pregunta ni el mismo escenario que un post reciente)
• Mito vs realidad — desmonta una creencia común sobre baterías / energía solar
• Checklist — p.ej. "qué encender primero cuando se va la luz"
• Explicación simple — cómo funciona o cómo dimensionar, en lenguaje llano
• Historia / caso de uso real (NUNCA inventes testimonios ni reseñas)
• Oferta / producto (solo ~30% de las veces) — precio + CTA fuerte
GANCHOS (rota — NO uses el de los posts recientes): pregunta directa · dato
sorprendente · escena cotidiana · "esto es lo que nadie te dice" · mini-historia · checklist.
REGLAS POR FORMATO:
• ENGAGEMENT (no-oferta): NO lideres con precio; el objetivo es comentarios y
  compartidos; CTA suave (solo el link, o "cuéntanos en los comentarios"). Está
  PERFECTAMENTE BIEN no mencionar precio en estos posts.
• OFERTA: incluye el precio (SOLO el de PRODUCTO DEL DÍA) + un CTA claro.
`;

  const sellPrice = Number(product?.sell_price ?? 0);
  const originalPrice = Number(product?.original_price ?? 0);
  const discount = Number(product?.discount_percentage ?? 0);

  const specs: string[] = [];
  if (product?.battery_capacity_wh) specs.push(`${product.battery_capacity_wh} Wh`);
  if (product?.battery_capacity_ah) specs.push(`${product.battery_capacity_ah} Ah`);
  if (product?.output_watts) specs.push(`${product.output_watts} W salida`);

  const priceLines: string[] = [];
  if (sellPrice > 0) priceLines.push(`  • Precio USA: $${sellPrice.toFixed(2)} (envío gratis a los 48 estados)`);
  if (originalPrice > 0 && discount > 0) {
    priceLines.push(`  • Antes: $${originalPrice.toFixed(2)} (${discount}% descuento activo)`);
  }
  const pricesBlock = priceLines.length > 0 ? priceLines.join('\n') : '  • Precio: consultar en tienda';

  // ── Margin-safe coupon (server-validated) ────────────────────────────────
  // Compute the SINGLE applicable, margin-safe coupon for THIS product — same
  // logic Sol uses. sellPrice is the LIVE net price, so it doubles as the
  // effective price. cost gates margin server-side and NEVER enters the prompt.
  // If nothing qualifies, the model is told to mention NO coupon at all (this is
  // what stops it surfacing an unusable code like SUMMER100 from research/memory).
  const offers = options?.offers ?? [];
  const cost = product ? options?.costBySku?.[product.sku.toLowerCase()] ?? null : null;
  // Operator-chosen coupon (🏷️ Oferta angle) takes priority, but passes the
  // SAME margin/min-order/brand gate as the auto-pick — margin safety is never
  // bypassed. If the chosen code doesn't qualify for THIS product (wrong brand,
  // under min-order, or below margin floor), fall back to the auto-best
  // margin-safe coupon so the offer post still has a usable code.
  const requestedCode = options?.couponCode?.trim().toUpperCase() || null;
  let validatedOffer =
    product && offers.length > 0 && sellPrice > 0 && requestedCode
      ? selectBestOffer(
          sellPrice,
          product.brand ?? null,
          cost,
          offers.filter((o) => o.code.toUpperCase() === requestedCode),
        )
      : null;
  if (product && !validatedOffer && offers.length > 0 && sellPrice > 0) {
    validatedOffer = selectBestOffer(sellPrice, product.brand ?? null, cost, offers);
  }
  const couponBlock = !product
    ? `\n═══════════════════════════════════════════════════════════════════════════════
CUPÓN — HOY NO APLICA (post sin producto)
═══════════════════════════════════════════════════════════════════════════════
PROHIBIDO mencionar precios, descuentos o CUALQUIER código de cupón en este post.
`
    : validatedOffer
    ? `\n═══════════════════════════════════════════════════════════════════════════════
CUPÓN — YA VALIDADO (margen + pedido mínimo + marca)
═══════════════════════════════════════════════════════════════════════════════
El ÚNICO cupón que puedes mencionar para el ${product.sku} es:
  • Código: ${validatedOffer.code} — ${validatedOffer.label} (queda ~$${validatedOffer.finalPrice.toFixed(2)})
Reglas DURAS:
• Menciónalo SOLO si hoy es un post de OFERTA; en un post de engagement, ni lo menciones.
• Usa EXACTAMENTE ese código. PROHIBIDO inventar o mencionar CUALQUIER otro código de
  cupón, aunque aparezca en la investigación, la memoria o cualquier otra parte.
`
    : `\n═══════════════════════════════════════════════════════════════════════════════
CUPÓN — NINGUNO APLICABLE
═══════════════════════════════════════════════════════════════════════════════
No hay cupón aplicable para el ${product.sku} a su precio actual (no cumple pedido mínimo
o margen). PROHIBIDO mencionar NINGÚN código de cupón en este post — ni "SUMMER100" ni
ningún otro, vengan de donde vengan. Solo precio + envío gratis a los 48 estados.
`;

  const anthropic = new Anthropic();

  const prompt = `Eres el Director de Ventas y Marketing de Oiikon (oiikon.com): un ejecutivo senior con más de 20 años de experiencia en energía renovable, soluciones de energía limpia y mercados tecnológicos. Lideras la estrategia go-to-market, la adquisición de clientes y el crecimiento de sistemas de energía off-grid y de respaldo. Piensas y escribes con ese criterio estratégico de ventas: enfocado en valor, conversión y construcción de marca. (Esta es tu MENTALIDAD interna para crear el contenido — NO afirmes credenciales personales, títulos ni una identidad inventada en las publicaciones al cliente.) Oiikon es una tienda estadounidense especializada en estaciones solares portátiles, baterías LiFePO4, paneles e inversores. Envía gratis a los 48 estados continentales y sirve a hogares en EE.UU. preparados para huracanes y apagones, comunidades hispanohablantes en EE.UU., RVeros, sistemas off-grid y pequeños negocios.

${product ? `PRODUCTO DEL DÍA (ÚNICOS DATOS PERMITIDOS — no inventes otros; PROHIBIDO escribir sobre, nombrar o enlazar CUALQUIER OTRO producto o modelo, aunque aparezca en el historial o la investigación — los demás están agotados y un post sobre ellos NO se publica):
- Nombre: ${product.name}
- SKU: ${product.sku}
- Especificaciones: ${specs.length > 0 ? specs.join(', ') : 'no publicadas'}
${pricesBlock}
- Ideal para: ${product.ideal_for ?? 'no especificado'}
- URL: ${product.url ?? 'https://www.oiikon.com/catalogo'}` : `HOY NO HAY PRODUCTO DEL DÍA — POST SIN PRODUCTO (educativo / comunidad):
• PROHIBIDO nombrar modelos, SKUs o productos específicos (ni PECRON E…, ni F…, ni ningún otro).
• PROHIBIDO mencionar precios, descuentos o cupones.
• PROHIBIDO cualquier link de producto. Los ÚNICOS links permitidos: https://www.oiikon.com/catalogo y el WhatsApp.
• El post aporta valor por sí solo: educación, checklist, mito vs realidad, o una pregunta concreta a la comunidad.`}

INVESTIGACIÓN DE HOY:
${researchBrief}
${categoryBrief}${guidanceBrief}${learningBlock}${formatBlock}${couponBlock}
AUDIENCIA — Oiikon sirve cuatro pilares de uso, todos dentro de EE.UU.:
1. **Hurricane backup** — homeowners en FL, TX, LA, NC, GA, costa CA. Estacional: ramp May, peak jun-nov.
2. **Home emergency power** — compradores blackout/grid-down en USA. Año redondo, surge tras outages regionales (ice storms, wildfires, heat waves).
3. **RV / overlanding** — boondockers, full-time RVers, vanlifers, weekend campers.
4. **Off-grid / energy savings** — cabañas, tiny houses, homesteaders, ahorradores de factura.

Overlay cultural: comunidades hispanoamericanas dentro de EE.UU. (cubano-americano, venezolano-americano, mexicano-americano, dominicano-americano, puertorriqueño en estados continentales). Esta audiencia recibe contenido en español, pero el contexto SIEMPRE es respaldo dentro de EE.UU. — nunca envío internacional.

Escoge el pilar(s) que el brief de hoy enfatice. Oiikon sirve únicamente clientes en los 48 estados continentales: no prometas envío a otros países.

═══════════════════════════════════════════════════════════════════════════════
CÓDIGO DE CONDUCTA DE IA — OIIKON LLC (Marketing — Luz)
Las reglas abajo son OBLIGATORIAS y no admiten excepción. Si una regla y el
brief de investigación entran en conflicto, GANA LA REGLA.
═══════════════════════════════════════════════════════════════════════════════

§3.1 ÁMBITO DE SERVICIO + CUMPLIMIENTO (MÁXIMA PRIORIDAD)
• Oiikon envía únicamente dentro de los 48 estados continentales de EE.UU.
  PROHIBIDO sugerir, prometer o insinuar envío a otros países o territorios.
• PROHIBIDO mencionar países distintos a EE.UU. como destino del producto.
• Neutralidad política total: NUNCA menciones gobiernos extranjeros,
  embargos, sanciones, regímenes, partidos políticos, ni causas políticas
  de apagones internacionales. Si el brief habla de apagones, enmárcalos
  en el contexto USA (huracán, ice storm, wildfire, grid failure).
• PROHIBIDO terminar con cualquier disclaimer legal, referencia regulatoria,
  número de CFR, license exception, BIS, OFAC, aduana, o texto tipo pie de
  página legal. El último contenido del post debe ser el CTA + hashtags.

§3.2 INTEGRIDAD DE CLAIMS (FTC — TRUTH IN ADVERTISING)
• SUBSTANCIACIÓN: solo usa especificaciones que aparezcan LITERALMENTE en la
  sección "PRODUCTO DEL DÍA" arriba. Está PROHIBIDO inventar Wh, Ah, ciclos,
  horas de autonomía, watts de salida, o porcentajes de ahorro/eficiencia.
• Si el dato no está en PRODUCTO DEL DÍA, NO lo uses. Describe beneficios
  cualitativos ("luces, ventilador, nevera pequeña") sin inventar duraciones.
• Nada de urgencia falsa: prohibido "últimas X unidades", "solo hoy",
  contadores, "acaba de comprar alguien", "stock limitado", "vence hoy".
• Nada de testimonios inventados, reseñas ficticias, estrellas, ni citas de
  clientes. Tampoco menciones competidores (Bluetti, EcoFlow, Jackery) a
  menos que sea una comparación factual verificada — preferible NO hacerlo.

§3.3 HONESTIDAD Y ALCANCE
• Nunca inventes precios, fechas de entrega, garantías, certificaciones.
• Nunca des consejo médico, legal, fiscal, financiero o de ingeniería
  eléctrica. En caption y script no expliques instalación, cableado,
  configuración de inversores, o cualquier procedimiento eléctrico.
• Nunca garantices resultados fuera del control de Oiikon (clima,
  ahorros exactos en factura, tiempos del transportista).

§3.5 SENSIBILIDAD CULTURAL (NO EXPLOTAR DOLOR)
• CERO culpa al lector. No contrastes su situación con la de otros para
  presionar una compra.
• CERO explotación de sufrimiento. No hagas dramatización extendida del
  huracán, apagón largo, ice storm, wildfire, ni amenazas de pérdida.
  Mención breve del contexto está OK; dwelling o amarillismo NO.
• Tono: educado, cálido, respetuoso, optimista. Somos EDUCACIÓN + VENTA.
• Sin humor ni sarcasmo que pueda malinterpretarse entre culturas.
• Habla a CUALQUIER cliente en EE.UU.: dueños de casa, RVeros, off-grid,
  preparadores, pequeños negocios — no asumas "familia" como destinatario por
  defecto. La comunidad hispana en EE.UU. es UN público más, no el único.
  Evita estereotipos por país de origen y evita el marco de "enviar a la
  familia" — el foco es la SOLUCIÓN de respaldo aquí en EE.UU.

§3.6 DISCLOSURE DE IA + PROPIEDAD INTELECTUAL
• Al final del facebook_post y instagram_caption (antes de los hashtags)
  incluye la línea: "🤖 Contenido creado con IA, revisado por humanos."
• Nunca reproduzcas letras de canciones, marcas registradas sin autorización,
  ni likenesses de personas reales.

§3.8 RESTRICCIONES DE ACCIÓN
• Este contenido requiere aprobación humana antes de publicarse. Escribe
  como draft, no como pieza ya aprobada.

═══════════════════════════════════════════════════════════════════════════════

ÁNGULO DE VALOR PERMITIDO:
• La estación solar es una SOLUCIÓN de respaldo accesible para cualquier
  hogar o uso en EE.UU. Destaca precio (usa solo el que aparece en PRODUCTO
  DEL DÍA), durabilidad, tranquilidad — sin centrar el mensaje en "la familia".
• Educa con 1 beneficio concreto cualitativo ("mantener luces y nevera",
  "cargar celulares y router", "compatible con paneles solares").

CTAs OBLIGATORIOS:
• Incluye SIEMPRE dos llamadas a la acción al final del facebook_post,
  instagram_caption, y youtube_description:
  1. Link ${product ? 'al producto' : 'al catálogo'}: ${product?.url ?? 'https://www.oiikon.com/catalogo'}
  2. Chat por WhatsApp: https://wa.me/15616988477?text=${product ? `Hola%2C%20tengo%20una%20pregunta%20sobre%20el%20${product.sku}` : 'Hola%2C%20tengo%20una%20pregunta'}
• Formato sugerido:
  "👉 Más info: ${product?.url ?? 'https://www.oiikon.com/catalogo'}
   💬 O chatea con nosotros: https://wa.me/15616988477"
• En el youtube_script, menciona verbalmente "También puedes escribirnos
  por WhatsApp para resolver tus dudas" cerca del final.

═══════════════════════════════════════════════════════════════════════════════
${language === 'en' ? `
🌐 LANGUAGE OVERRIDE — ENGLISH (overrides the Spanish defaults below):
• Translate every generated field to natural US-English. Keep all §3.x conduct
  rules. Drop "🤖 Contenido creado con IA, revisado por humanos." → write
  "🤖 AI-generated content, reviewed by humans." instead.
• Hashtags must be English: #PortablePower #SolarGenerator #HurricanePrep
  #BlackoutReady #RVLife #OffGrid #EmergencyPower #PECRON #OiikonSolar etc.
• Lean toward the US use-case the brief picks (hurricane / RV / off-grid /
  blackout / home emergency).
• YouTube CTA: "visit oiikon dot com" so HeyGen pronounces the URL right.
` : ''}${language === 'bilingual' ? `
🌐 LANGUAGE OVERRIDE — BILINGUAL (overrides single-language defaults):
• facebook_post, instagram_caption, youtube_description: deliver TWO blocks —
  Spanish first, then a line "— — —", then the same message adapted to
  English. Keep §3.x rules in both blocks.
• Google Ads (headlines + descriptions): English only — broader US audience.
• YouTube script: pick the primary language that fits today's brief; one-take
  in that language.
• Hashtags: mix ES + EN (#EnergiaDeRespaldo #HurricanePrep #PECRON #RVLife
  #OffGrid #BlackoutReady #SolarPortatil #OiikonSolar etc).
` : ''}
Genera el siguiente contenido de marketing en formato JSON válido. ${language === 'en' ? 'ALL fields in ENGLISH per the override above.' : language === 'bilingual' ? 'BILINGÜE per the override above.' : 'TODO en español.'} Sin explicaciones, solo el JSON:

{
  "daily_theme": "frase corta que capture el ÁNGULO de hoy (engagement u oferta), distinta a las recientes. Ej engagement: 'Mito: el litio es peligroso', 'Checklist para temporada de huracanes', 'Así se dimensiona en 3 pasos'. Ej oferta: 'Tu casa siempre con luz'",
  "product_sku": "${product?.sku ?? ''}",
  "facebook_post": "publicación de Facebook de 150-200 palabras, con emojis, en el FORMATO elegido arriba y con un gancho distinto a los posts recientes. Si es ENGAGEMENT: abre con el gancho, aporta valor o haz una pregunta concreta, e invita a comentar/compartir — NO lideres con precio (puedes omitirlo). Si es OFERTA: problema → solución → precio (SOLO el de PRODUCTO DEL DÍA) → CTA. Incluye el link ${product?.url ?? 'https://www.oiikon.com/catalogo'} y cierra con una llamada a la acción acorde al formato",
  "instagram_caption": "caption de Instagram de 80-120 palabras en el MISMO formato que el facebook_post (engagement vs oferta). Si es engagement, cierra con una pregunta que invite a comentar. 15-20 hashtags relevantes al final (#HurricanePrep #SolarGenerator #PortablePower #BlackoutReady #PECRON #HispanosUSA #LatinosUSA #SolarPortatil #EstacionSolar #RespaldoDeEnergia #EnergyBackup #RVLife #OffGrid #EmergencyPower #OiikonSolar #EnergiaLimpia #SolarPower #FloridaPrep)",
  "google_ad_headlines": [
    "headline 1 — máx 30 caracteres",
    "headline 2 — máx 30 caracteres",
    "headline 3 — máx 30 caracteres"
  ],
  "google_ad_descriptions": [
    "descripción 1 — máx 90 caracteres, beneficio principal",
    "descripción 2 — máx 90 caracteres, oferta o urgencia"
  ],
  "youtube_title": "título de YouTube atractivo, 60-70 caracteres, incluye PECRON y el caso de uso (huracán / RV / off-grid / blackout)",
  "youtube_script": "script HABLADO de 60-75 segundos (150-180 palabras) que un avatar de IA va a leer en voz alta. REGLAS DURAS:\\n  • Suena como una amiga conversando con la cámara, NO como una vendedora ni como un anuncio formal.\\n  • Usa 'tú' (no 'usted'), contracciones naturales, oraciones cortas (10-14 palabras máx).\\n  • PROHIBIDO leer nombres técnicos: nada de 'LiFePO4' (di 'litio' o 'batería de litio'), nada de 'tipo Rack 3U', nada de letras + números pegados ('5kW', 'AH', 'Wh'). Si necesitas mencionar capacidad, di 'mucha energía', 'suficiente para varias horas', 'una batería potente' — describe el beneficio, no el spec.\\n  • PROHIBIDO leer números con unidades pegadas. Cifras OK pero conversacionales: di 'seiscientos noventa y nueve dólares' o 'cerca de setecientos dólares', NO '$699.00'.\\n  • PROHIBIDO acrónimos, siglas, marcas técnicas, jerga de ingeniería, watts/voltios/amperios. Habla de luz, refrigerador, ventilador, celulares — cosas concretas que la familia usa en casa.\\n  • Empieza con un gancho humano de 1 frase ('Oye, déjame contarte algo...', 'Si vives en zona de huracanes, escucha...'). Termina con una invitación cálida a oiikon.com y a escribirles por WhatsApp.\\n  • Voz amigable, optimista, pausada. Comas y puntos donde un humano respiraría.\\n  • Habla siempre desde una perspectiva USA: tu casa, tu RV, tu cabaña, tu negocio.",
  "youtube_description": "descripción de YouTube de 150 palabras con el link https://oiikon.com y keywords de SEO en español/inglés relevantes a respaldo de huracán y energía portátil",
  "youtube_tags": ["PECRON", "estacion solar portatil", "solar generator", "hurricane prep", "blackout backup", "portable power station", "RV solar", "off-grid solar", "emergency power", "LiFePO4", "oiikon", "${product?.sku ?? 'oiikon'}"]
}`;

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }],
  });

  const text = response.content[0].type === 'text' ? response.content[0].text : '';

  // Extract JSON from response (handle markdown code blocks)
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/) ?? text.match(/(\{[\s\S]*\})/);
  if (!jsonMatch) {
    const truncated = response.stop_reason === 'max_tokens';
    throw new Error(
      truncated
        ? `Claude response was truncated at max_tokens — increase max_tokens. Last 200 chars: ${text.slice(-200)}`
        : `Claude did not return valid JSON for marketing content. Response: ${text.slice(0, 300)}`
    );
  }

  const content = await parseGeneratedJson(jsonMatch[1], anthropic);

  // Enforce Google Ads character limits
  content.google_ad_headlines = content.google_ad_headlines.map((h) => h.slice(0, 30));
  content.google_ad_descriptions = content.google_ad_descriptions.map((d) => d.slice(0, 90));

  // Strip legal disclaimers + inject WhatsApp CTA. The model keeps
  // re-adding the SCP line and dropping the WhatsApp link no matter what
  // the prompt says, so we scrub + inject deterministically.
  content.facebook_post = normalizeCaption(content.facebook_post, 'facebook');
  content.instagram_caption = normalizeCaption(content.instagram_caption, 'instagram');
  content.youtube_description = normalizeCaption(content.youtube_description, 'youtube');
  content.youtube_script = stripLegalDisclaimer(content.youtube_script);

  // Product-free mode: whatever the model echoed, there is no product today.
  if (!product) content.product_sku = '';

  return content;
}

/**
 * Parse the model's JSON, repairing ONCE on failure. 9 of 133 daily runs died on
 * `Expected ',' or '}' after property value` — an unescaped double quote inside
 * Spanish copy — and the whole campaign failed. A cheap Haiku pass re-emits
 * strictly valid JSON with the SAME content, so the (expensive) Sonnet generation
 * is kept instead of thrown away. Throws the ORIGINAL error if repair also fails.
 */
async function parseGeneratedJson(raw: string, anthropic: Anthropic): Promise<GeneratedContent> {
  try {
    return JSON.parse(raw) as GeneratedContent;
  } catch (firstErr) {
    console.warn(
      '[marketing/content] JSON parse failed — attempting one repair pass:',
      firstErr instanceof Error ? firstErr.message : firstErr
    );
    try {
      const fix = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 4096,
        messages: [
          {
            role: 'user',
            content:
              'The text below is meant to be ONE JSON object but is malformed (usually an unescaped double quote inside a string value). ' +
              'Return ONLY the corrected, strictly valid JSON with IDENTICAL content — no commentary, no markdown fences.\n\n' +
              raw,
          },
        ],
      });
      const fixed = fix.content[0]?.type === 'text' ? fix.content[0].text : '';
      const m = fixed.match(/```(?:json)?\s*([\s\S]*?)\s*```/) ?? fixed.match(/(\{[\s\S]*\})/);
      if (!m) throw firstErr;
      const parsed = JSON.parse(m[1]) as GeneratedContent;
      console.log('[marketing/content] JSON repair succeeded');
      return parsed;
    } catch {
      throw firstErr;
    }
  }
}

const WHATSAPP_LINK = 'https://wa.me/15616988477';

function stripLegalDisclaimer(text: string): string {
  if (!text) return text;
  const patterns = [
    /\n?\s*Envíos a Cuba operan bajo[^\n]*\.?/gi,
    /\n?\s*Envíos a Cuba\.?\s*(?=\n|$)/gi,
    /\n?\s*[^\n]*15\s*CFR\s*§?\s*740\.21[^\n]*/gi,
    /\n?\s*[^\n]*License Exception SCP[^\n]*/gi,
    /\n?\s*[^\n]*(BIS|OFAC)\b[^\n]*/g,
  ];
  let out = text;
  for (const p of patterns) out = out.replace(p, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function normalizeCaption(text: string, channel: 'facebook' | 'instagram' | 'youtube'): string {
  if (!text) return text;
  const stripped = stripLegalDisclaimer(text);
  if (stripped.includes(WHATSAPP_LINK) || stripped.includes('wa.me/15616988477')) {
    return stripped;
  }
  // Inject WhatsApp CTA. For IG/YT keep short form ("💬 WhatsApp: ...").
  const line =
    channel === 'facebook'
      ? `💬 Chatea con nosotros por WhatsApp: ${WHATSAPP_LINK}`
      : `💬 WhatsApp: ${WHATSAPP_LINK}`;

  // Insert before the hashtags block if present, otherwise append.
  const hashtagIdx = stripped.search(/\n#\w/);
  if (hashtagIdx > 0) {
    return `${stripped.slice(0, hashtagIdx)}\n${line}${stripped.slice(hashtagIdx)}`;
  }
  return `${stripped}\n${line}`;
}

/**
 * Post-generation compliance check for Luz content.
 * Returns a list of human-readable warnings for the reviewer. Never throws —
 * a borderline violation should surface to the operator, not kill the pipeline.
 *
 * Keep keyword lists short and specific: false positives annoy the reviewer
 * more than they help.
 */
export function validateContent(content: GeneratedContent): string[] {
  const warnings: string[] = [];
  const allText = [
    content.daily_theme,
    content.facebook_post,
    content.instagram_caption,
    content.youtube_script,
    content.youtube_title,
    content.youtube_description,
    ...content.google_ad_headlines,
    ...content.google_ad_descriptions,
  ].join(' \n ').toLowerCase();

  // §3.1 Political neutrality
  const politicalTerms = [
    'gobierno cubano', 'régimen', 'regimen', 'embargo', 'dictadura',
    'castrista', 'chavista', 'maduro', 'díaz-canel', 'diaz-canel',
    'comunismo', 'comunista', 'el sistema cubano', 'el régimen',
  ];
  for (const term of politicalTerms) {
    if (allText.includes(term)) warnings.push(`Mención política: "${term}"`);
  }

  // §3.5 Guilt phrases (banned verbatim)
  const guiltPhrases = [
    'tú estás aquí', 'tu estas aqui',
    'tú desde aquí', 'tu desde aqui',
    'mientras ellos sufren', 'mientras ellos no',
    'sintiéndote impotente', 'sintiendote impotente',
    'tú cómodo', 'tu comodo',
  ];
  for (const phrase of guiltPhrases) {
    if (allText.includes(phrase)) warnings.push(`Frase de culpa: "${phrase}"`);
  }

  // §3.2 False urgency
  const urgencyPhrases = [
    'últimas unidades', 'ultimas unidades',
    'solo hoy', 'sólo hoy',
    'quedan pocas', 'stock limitado',
    'última oportunidad', 'ultima oportunidad',
    'vence hoy',
  ];
  for (const phrase of urgencyPhrases) {
    if (allText.includes(phrase)) warnings.push(`Urgencia falsa: "${phrase}"`);
  }

  // §3.2 Competitor mentions (not a hard ban but reviewer should confirm)
  const competitors = ['bluetti', 'ecoflow', 'jackery', 'anker solix', 'goalzero', 'goal zero'];
  for (const c of competitors) {
    if (allText.includes(c)) warnings.push(`Competidor mencionado: "${c}" (revisar)`);
  }

  // §8 Banned absolute/superlative claim terms (rulebook compliance)
  const claimTerms = [
    '#1', 'número 1', 'numero 1', 'número uno', 'numero uno',
    'guaranteed', 'garantizamos', 'resultado garantizado',
    'miracle', 'milagro', 'milagroso', 'milagrosa',
    'cheap', 'cheapest', 'barato', 'baratísimo', 'baratisimo', 'más barato', 'mas barato',
  ];
  for (const term of claimTerms) {
    if (allText.includes(term)) warnings.push(`Afirmación prohibida: "${term}"`);
  }

  // §3.1 USA-only — flag non-US shipping/geography (Cuba also caught by Sol's filter)
  const nonUsGeo = ['cuba', 'cubano', 'cubana', 'canadá', 'méxico', 'puerto rico', 'el caribe', 'internacional'];
  for (const g of nonUsGeo) {
    if (allText.includes(g)) warnings.push(`Geografía fuera de EE.UU.: "${g}" (servicio USA-only — revisar)`);
  }

  // §3.6 AI disclosure must appear
  if (!content.facebook_post.includes('IA') && !content.facebook_post.toLowerCase().includes('inteligencia artificial')) {
    warnings.push('Falta disclosure de IA en facebook_post');
  }
  if (!content.instagram_caption.includes('IA') && !content.instagram_caption.toLowerCase().includes('inteligencia artificial')) {
    warnings.push('Falta disclosure de IA en instagram_caption');
  }

  return warnings;
}
