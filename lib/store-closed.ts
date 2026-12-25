// ─────────────────────────────────────────────────────────────────────────────
// Store closed (owner 2026-12-24: "we no longer do business").
//
// ONE switch: site_settings 'store_closed' = 'true'. While it is on:
//   • Sol sells nothing: every customer gets the fixed text below (no AI call).
//   • A customer who writes about an order they already have goes to the owner.
//   • Jobs that sell, follow up or publish do not run (see middleware.ts).
//   • The database refuses new orders (trigger on public.orders).
// Set it back to 'false' to reopen. No deploy needed either way.
//
// Plain fetch with the public key, so it works in middleware (edge) and routes.
// ─────────────────────────────────────────────────────────────────────────────

const CACHE_MS = 60_000;
let cached: { value: boolean; at: number } | null = null;

export function parseStoreClosed(rows: unknown): boolean {
  if (!Array.isArray(rows)) return false;
  const row = rows[0] as { setting_value?: unknown } | undefined;
  return String(row?.setting_value ?? '').trim().toLowerCase() === 'true';
}

/** On a read error the last known answer stands; with none, the store is open. */
export async function isStoreClosed(): Promise<boolean> {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return cached?.value ?? false;
  try {
    const res = await fetch(
      `${url}/rest/v1/site_settings?select=setting_value&setting_key=eq.store_closed&is_active=eq.true&limit=1`,
      { headers: { apikey: key, authorization: `Bearer ${key}` }, cache: 'no-store', signal: AbortSignal.timeout(4_000) },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cached = { value: parseStoreClosed(await res.json()), at: now };
    return cached.value;
  } catch (err) {
    console.warn('[store-closed] setting read failed:', err);
    return cached?.value ?? false;
  }
}

/** Is the customer writing about an order they already have? "Quiero hacer un
 * pedido" is a new sale, so the bare word "pedido" is not enough. */
export function isExistingOrderMessage(text: string): boolean {
  const t = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return (
    /\bord-\d/.test(t) ||
    /\b(mi|mis|nuestro) (pedido|pedidos|orden|ordenes|compra|entrega|paquete|envio)\b/.test(t) ||
    /\b(ya )?(compre|pague|ordene)\b/.test(t) ||
    /\b(reembolso|devolucion|garantia|rastreo|rastrear)\b/.test(t) ||
    /\bno (me )?(ha |han )?(llegado|llego)\b/.test(t) ||
    /\b(my|our) (order|orders|purchase|package|delivery)\b/.test(t) ||
    /\bi (already )?(bought|paid|ordered)\b/.test(t) ||
    /\b(refund|warranty|tracking)\b/.test(t)
  );
}

export const STORE_CLOSED_REASON = 'store_closed_existing_order';

const TEXT = {
  es: {
    closed:
      'Hola, gracias por escribir a Oiikon. La tienda cerró y ya no recibimos pedidos nuevos.\n\n' +
      'Si ya tiene un pedido con nosotros, escriba «mi pedido» con el número de la orden y una persona le responde. También puede escribir a info@oiikon.com.\n\n' +
      'Gracias por su confianza.',
    again:
      'La tienda está cerrada y no podemos tomar pedidos nuevos. Si ya tiene un pedido, escriba «mi pedido» con el número de la orden.',
    order:
      'Gracias por escribir. La tienda cerró, pero seguimos atendiendo los pedidos ya hechos. Le pasé su mensaje a una persona del equipo, que le responde por aquí. También puede escribir a info@oiikon.com con el número de su orden.',
    orderWeb:
      'Gracias por escribir. La tienda cerró, pero seguimos atendiendo los pedidos ya hechos. Avisé a una persona del equipo. Para que podamos responderle, escriba a info@oiikon.com o al WhatsApp +1 (561) 698-8477 con el número de su orden.',
  },
  en: {
    closed:
      'Hi, thank you for writing to Oiikon. The store has closed and we no longer take new orders.\n\n' +
      'If you already have an order with us, write "my order" with your order number and a person will answer you. You can also email info@oiikon.com.\n\n' +
      'Thank you for your trust.',
    again:
      'The store is closed and we cannot take new orders. If you already have an order, write "my order" with your order number.',
    order:
      'Thank you for writing. The store has closed, but we still take care of orders already placed. I passed your message to a person on the team, who will answer you here. You can also email info@oiikon.com with your order number.',
    orderWeb:
      'Thank you for writing. The store has closed, but we still take care of orders already placed. I told a person on the team. So we can answer you, email info@oiikon.com or write on WhatsApp to +1 (561) 698-8477 with your order number.',
  },
} as const;

export function storeClosedReply(opts: {
  text: string;
  lang: string | null | undefined;
  toldBefore: boolean;
  channel: 'whatsapp' | 'web';
}): { reply: string; existingOrder: boolean } {
  const t = opts.lang === 'en' ? TEXT.en : TEXT.es;
  if (isExistingOrderMessage(opts.text)) {
    return { reply: opts.channel === 'web' ? t.orderWeb : t.order, existingOrder: true };
  }
  return { reply: opts.toldBefore ? t.again : t.closed, existingOrder: false };
}

/** Did we already tell this customer that the store closed? */
export function wasToldClosed(history: Array<{ role: string; content: string }>): boolean {
  const known = [TEXT.es, TEXT.en].flatMap((t) => Object.values(t) as string[]);
  return history.some((m) => m.role === 'assistant' && known.includes(m.content));
}

/** Jobs that sell, follow up, publish or learn from sales. Order alerts,
 * deliveries, supplier messages, conversions and hand-off reminders keep running. */
const CLOSED_JOBS = new Set([
  'followups', 'send-followups', 'sales-followup', 'paylink-nudge', 'web-lead-followup',
  'marketing-daily', 'marketing-publish', 'finalize-videos', 'comment-responder',
  'sol-learning', 'refresh-competitors', 'competitor-stats', 'hot-leads-digest',
  'social-stats', 'sync-inventory', 'pecron-map-audit', 'catalog-price-drift',
]);

export function isClosedJob(pathname: string): boolean {
  if (pathname === '/api/admin/audience-sync') return true;
  const m = /^\/api\/cron\/([a-z-]+)\/?$/.exec(pathname);
  return !!m && CLOSED_JOBS.has(m[1]);
}
