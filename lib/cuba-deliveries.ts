// ============================================================
// Tienda Cuba — delivery deadlines and shared trips
// ============================================================
// Owner 2026-12-19: "we need to track this to ask for delivery to make sure we
// don't pass the date we agree" (every Cuba order) and "if we have orders,
// recommend delivery in the same trip to optimize fuel". Alerts by email and
// WhatsApp ("a and B").
//
// Deadline = time the order was paid + the delivery time the store promised
// when the order was placed (orders.order_data, written by create_cuba_order):
//   delivery_hours_max — products already in Cuba: 48 (near area) or 120 (far area)
//   days_max           — products shipped by sea from Florida (zone days)
// When paid_at is missing (older orders marked paid by hand) the order's
// creation time is used, which gives an EARLIER deadline, never a later one.
//
// Shared trips: pending deliveries of products already in Cuba are grouped by
// province; two or more in the same province are suggested as one trip, to
// leave before the earliest deadline of the group. The driver still picks the
// route. Pure functions only; the cron route does the I/O.

export type CubaOrderRow = {
  order_number: string;
  status: string | null;
  payment_status: string | null;
  paid_at: string | null;
  created_at: string;
  is_test?: boolean | null;
  customer_name?: string | null; // recipient in Cuba
  customer_phone?: string | null; // recipient phone in Cuba
  shipping_address?: Record<string, unknown> | null;
  order_data?: Record<string, unknown> | null;
  items?: Array<Record<string, unknown>> | null;
};

export type PendingDelivery = {
  orderNumber: string;
  status: string;
  province: string;
  municipality: string;
  address: string;
  recipient: string;
  phone: string;
  items: string;
  inCuba: boolean; // product already in Cuba (driver delivery), not a sea shipment
  startAt: Date; // paid time (or creation time when paid time is missing)
  paidAtKnown: boolean;
  deliverBy: Date;
  hoursLeft: number; // negative when late
};

export type DeliveryBucket = 'late' | 'due24h' | 'later';

const CLOSED = new Set(['delivered', 'cancelled', 'refunded']);
const HOUR = 3_600_000;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}
function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The promised delivery time in hours, or 0 when the order does not say. */
export function promisedHours(orderData: Record<string, unknown> | null | undefined): number {
  const d = orderData ?? {};
  const h = num(d.delivery_hours_max);
  if (h) return h;
  const days = num(d.days_max);
  return days ? days * 24 : 0;
}

/** Paid Cuba orders not yet delivered, with their deadline. Test orders are skipped. */
export function pendingDeliveries(rows: CubaOrderRow[], now: Date): PendingDelivery[] {
  const out: PendingDelivery[] = [];
  for (const o of rows) {
    if (o.is_test) continue;
    if (o.payment_status !== 'paid') continue;
    const status = str(o.status) || 'confirmed';
    if (CLOSED.has(status)) continue;
    const hours = promisedHours(o.order_data);
    if (!hours) continue;
    const paidAtKnown = !!o.paid_at && !Number.isNaN(Date.parse(o.paid_at));
    const startAt = new Date(paidAtKnown ? (o.paid_at as string) : o.created_at);
    if (Number.isNaN(startAt.getTime())) continue;
    const deliverBy = new Date(startAt.getTime() + hours * HOUR);
    const a = o.shipping_address ?? {};
    const od = o.order_data ?? {};
    const items = (o.items ?? [])
      .map((i) => `${num(i.quantity) || 1}× ${str(i.name) || str(i.sku)}`)
      .filter((s) => s.length > 3)
      .join(', ');
    out.push({
      orderNumber: o.order_number,
      status,
      province: str(a.province),
      municipality: str(a.municipality),
      address: [str(a.street), str(a.reparto)].filter(Boolean).join(', '),
      recipient: str(o.customer_name),
      phone: str(o.customer_phone),
      items,
      inCuba: od.in_cuba === true || num(od.delivery_hours_max) > 0,
      startAt,
      paidAtKnown,
      deliverBy,
      hoursLeft: (deliverBy.getTime() - now.getTime()) / HOUR,
    });
  }
  return out.sort((x, y) => x.deliverBy.getTime() - y.deliverBy.getTime());
}

export function bucketOf(p: PendingDelivery): DeliveryBucket {
  if (p.hoursLeft < 0) return 'late';
  if (p.hoursLeft <= 24) return 'due24h';
  return 'later';
}

export type TripGroup = { province: string; orders: PendingDelivery[]; leaveBefore: Date };

/** Two or more pending in-Cuba deliveries in the same province → one suggested trip. */
export function tripGroups(pending: PendingDelivery[]): TripGroup[] {
  const by = new Map<string, PendingDelivery[]>();
  for (const p of pending) {
    if (!p.inCuba || !p.province) continue;
    const list = by.get(p.province) ?? [];
    list.push(p);
    by.set(p.province, list);
  }
  const groups: TripGroup[] = [];
  for (const [province, orders] of by) {
    if (orders.length < 2) continue;
    const leaveBefore = new Date(Math.min(...orders.map((o) => o.deliverBy.getTime())));
    groups.push({ province, orders, leaveBefore });
  }
  return groups.sort((a, b) => a.leaveBefore.getTime() - b.leaveBefore.getTime());
}

const STATUS_ES: Record<string, string> = {
  confirmed: 'pagado',
  processing: 'preparando',
  shipped: 'en camino',
};

/** "sáb 21 dic, 3:00 p. m." in Cuba time. */
export function cubaTime(d: Date): string {
  return new Intl.DateTimeFormat('es', {
    timeZone: 'America/Havana',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(d);
}

function leftText(h: number): string {
  const abs = Math.abs(h);
  const t = abs < 48 ? `${Math.max(1, Math.round(abs))} h` : `${Math.round(abs / 24)} días`;
  return h < 0 ? `atrasado ${t}` : `faltan ${t}`;
}

function lineOf(p: PendingDelivery): string {
  const place = [p.municipality, p.province].filter(Boolean).join(', ');
  const who = [p.recipient, p.phone].filter(Boolean).join(', ');
  return [
    `• ${p.orderNumber} · ${place}${p.inCuba ? '' : ' (envío marítimo)'}`,
    p.items ? `  ${p.items}` : '',
    who ? `  Recibe: ${who}` : '',
    p.address ? `  Dirección: ${p.address}` : '',
    `  Entregar antes de: ${cubaTime(p.deliverBy)} (${leftText(p.hoursLeft)})` +
      (STATUS_ES[p.status] ? ` · estado: ${STATUS_ES[p.status]}` : '') +
      (p.paidAtKnown ? '' : ' · contado desde la creación del pedido'),
  ]
    .filter(Boolean)
    .join('\n');
}

/** The daily message (same text for WhatsApp and email). Empty when nothing is pending. */
export function digestLines(pending: PendingDelivery[]): string[] {
  if (pending.length === 0) return [];
  const lines: string[] = [`Entregas Tienda Cuba pendientes: ${pending.length}`];
  const sections: Array<[DeliveryBucket, string]> = [
    ['late', '⚠️ ATRASADAS'],
    ['due24h', '⏰ VENCEN EN MENOS DE 24 H'],
    ['later', '📦 MÁS ADELANTE'],
  ];
  for (const [b, title] of sections) {
    const list = pending.filter((p) => bucketOf(p) === b);
    if (!list.length) continue;
    lines.push('', title, ...list.map(lineOf));
  }
  const trips = tripGroups(pending);
  if (trips.length) {
    lines.push('', '🚗 MISMO VIAJE (ahorra gasolina; el chofer decide la ruta)');
    for (const g of trips) {
      const list = g.orders.map((o) => `${o.orderNumber} (${o.municipality || 'sin municipio'})`).join(', ');
      lines.push(`• ${g.province}: ${list} — salir antes de ${cubaTime(g.leaveBefore)}`);
    }
  }
  lines.push('', 'Al entregar, marca el pedido como "Entregado" en el admin de oiikon.com.');
  return lines;
}
