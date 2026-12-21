// ============================================================
// WhatsApp notice for a new paid order (owner 2026-12-21)
// ============================================================
// The store already emails the owner for every new order. The owner asked for
// a WhatsApp text as well. Pure rules live here (no network, no database).

/** Only orders paid this recently are announced: a late notice is noise, and
 *  the first run after a deploy must not announce old orders. */
export const ORDER_ALERT_MAX_AGE_MINUTES = 180;
export const ORDER_ALERT_MAX_PER_RUN = 5;

export interface OrderForAlert {
  id: string;
  order_number: string | null;
  total: number | string | null;
  payment_status: string | null;
  payment_method: string | null;
  paid_at: string | null;
  is_test: boolean | null;
  is_ship_to_cuba: boolean | null;
  customer_name: string | null;
  items: unknown;
  shipping_address: unknown;
}

/** Why an order gets NO WhatsApp notice, or null when it should get one. */
export function orderAlertSkipReason(o: OrderForAlert, now: Date): string | null {
  if (o.is_test) return 'test order';
  if (o.payment_status !== 'paid') return 'not paid';
  if (!o.paid_at) return 'no paid_at';
  const ageMin = (now.getTime() - Date.parse(o.paid_at)) / 60_000;
  if (!Number.isFinite(ageMin)) return 'invalid paid_at';
  if (ageMin < 0) return 'paid_at in the future';
  if (ageMin > ORDER_ALERT_MAX_AGE_MINUTES) return 'paid too long ago';
  return null;
}

function money(v: number | string | null): string {
  const n = Number(v);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : '—';
}

function itemLines(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 6).map((raw) => {
    const it = (raw ?? {}) as { name?: unknown; quantity?: unknown; sku?: unknown };
    const name = String(it.name ?? it.sku ?? 'Producto').slice(0, 70);
    const qty = Number(it.quantity);
    return `• ${name} × ${Number.isFinite(qty) && qty > 0 ? qty : 1}`;
  });
}

function placeLine(o: OrderForAlert): string {
  const a = (o.shipping_address ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).trim() : '');
  if (o.is_ship_to_cuba) {
    const place = [s('municipality'), s('province')].filter(Boolean).join(', ');
    return `Destino: Cuba${place ? ` — ${place}` : ''}`;
  }
  const place = [s('city'), s('state')].filter(Boolean).join(', ');
  return `Destino: EE.UU.${place ? ` — ${place}` : ''}`;
}

/** The WhatsApp text for the owner. No street address, phone or email: the
 *  store's email and the admin page carry the full details. */
export function orderAlertLines(o: OrderForAlert): string[] {
  return [
    `🛒 Pedido nuevo pagado: ${o.order_number ?? '(sin número)'}`,
    `Total: ${money(o.total)}${o.payment_method ? ` · ${o.payment_method}` : ''}`,
    ...itemLines(o.items),
    `Cliente: ${(o.customer_name ?? '').trim() || '—'}`,
    placeLine(o),
    'Los datos completos están en el correo del pedido y en el panel de la tienda.',
  ];
}
