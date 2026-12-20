// Smoke test for lib/cuba-deliveries.ts — run: npx tsx scripts/smoke-cuba-deliveries.ts
import { pendingDeliveries, digestLines, bucketOf, tripGroups, promisedHours, type CubaOrderRow } from '../lib/cuba-deliveries';

let pass = 0, fail = 0;
function check(name: string, ok: boolean) { if (ok) pass++; else { fail++; console.log('FAIL', name); } }

const now = new Date('2026-12-21T13:00:00Z');
const base = { payment_status: 'paid', created_at: '2026-12-15T10:00:00Z', is_test: false, items: [{ name: 'Panel solar Waaree 590 W', quantity: 2 }] };
const rows: CubaOrderRow[] = [
  // far area (Caimito), paid 19 Dec 14:00 UTC, 120 h → 24 Dec 14:00 UTC (later)
  { ...base, order_number: 'ORD-A', status: 'confirmed', paid_at: '2026-12-19T14:00:00Z', customer_name: 'Juan Pérez', customer_phone: '51234567',
    shipping_address: { province: 'Artemisa', municipality: 'Caimito', street: 'Calle 1' }, order_data: { delivery_hours_max: 120, in_cuba: true } },
  // near area (Bauta), paid 20 Dec 15:00 UTC, 48 h → 22 Dec 15:00 UTC (due in 26 h → later)
  { ...base, order_number: 'ORD-B', status: 'processing', paid_at: '2026-12-20T15:00:00Z',
    shipping_address: { province: 'Artemisa', municipality: 'Bauta' }, order_data: { delivery_hours_max: 48, in_cuba: true } },
  // near area (Cerro), paid 20 Dec 01:00 UTC, 48 h → 22 Dec 01:00 UTC (12 h left → due24h)
  { ...base, order_number: 'ORD-C', status: 'confirmed', paid_at: '2026-12-20T01:00:00Z',
    shipping_address: { province: 'La Habana', municipality: 'Cerro' }, order_data: { delivery_hours_max: 48, in_cuba: true } },
  // late: paid 18 Dec 10:00 UTC, 48 h → 20 Dec 10:00 UTC
  { ...base, order_number: 'ORD-D', status: 'shipped', paid_at: '2026-12-18T10:00:00Z',
    shipping_address: { province: 'Mayabeque', municipality: 'Quivicán' }, order_data: { delivery_hours_max: 48, in_cuba: true } },
  // no paid_at: counted from created_at (15 Dec 10:00) + 45 days, sea shipment
  { ...base, order_number: 'ORD-E', status: 'confirmed', paid_at: null,
    shipping_address: { province: 'Pinar del Río', municipality: 'Viñales' }, order_data: { days_max: 45 } },
  // excluded: delivered, cancelled, unpaid, test, no promise
  { ...base, order_number: 'ORD-X1', status: 'delivered', paid_at: '2026-12-18T10:00:00Z', order_data: { delivery_hours_max: 48 } },
  { ...base, order_number: 'ORD-X2', status: 'cancelled', paid_at: '2026-12-18T10:00:00Z', order_data: { delivery_hours_max: 48 } },
  { ...base, order_number: 'ORD-X3', status: 'pending_payment', payment_status: 'pending', paid_at: null, order_data: { delivery_hours_max: 48 } },
  { ...base, order_number: 'ORD-X4', status: 'confirmed', is_test: true, paid_at: '2026-12-20T10:00:00Z', order_data: { delivery_hours_max: 48 } },
  { ...base, order_number: 'ORD-X5', status: 'confirmed', paid_at: '2026-12-20T10:00:00Z', order_data: {} },
];

const p = pendingDeliveries(rows, now);
check('5 pending', p.length === 5);
check('sorted by deadline (late first)', p[0].orderNumber === 'ORD-D');
const by = Object.fromEntries(p.map((x) => [x.orderNumber, x]));
check('far 120 h deadline', by['ORD-A'].deliverBy.toISOString() === '2026-12-24T14:00:00.000Z');
check('near 48 h deadline', by['ORD-B'].deliverBy.toISOString() === '2026-12-22T15:00:00.000Z');
check('ORD-D late', bucketOf(by['ORD-D']) === 'late');
check('ORD-C due in 24 h', bucketOf(by['ORD-C']) === 'due24h');
check('ORD-B later (26 h)', bucketOf(by['ORD-B']) === 'later');
check('missing paid_at → creation time', by['ORD-E'].paidAtKnown === false && by['ORD-E'].deliverBy.toISOString() === '2027-01-29T10:00:00.000Z');
check('sea order not in Cuba', by['ORD-E'].inCuba === false);
check('promisedHours days', promisedHours({ days_max: 2 }) === 48 && promisedHours({}) === 0);

const g = tripGroups(p);
check('one trip group (Artemisa)', g.length === 1 && g[0].province === 'Artemisa' && g[0].orders.length === 2);
check('leave before earliest deadline', g[0].leaveBefore.toISOString() === '2026-12-22T15:00:00.000Z');

const msg = digestLines(p).join('\n');
check('header count', msg.startsWith('Entregas Tienda Cuba pendientes: 5'));
check('late section', msg.includes('⚠️ ATRASADAS') && msg.includes('ORD-D'));
check('due section', msg.includes('⏰ VENCEN EN MENOS DE 24 H'));
check('trip line', /• Artemisa: ORD-B \(Bauta\), ORD-A \(Caimito\)/.test(msg));
check('recipient shown', msg.includes('Recibe: Juan Pérez, 51234567'));
check('creation-time note', msg.includes('contado desde la creación del pedido'));
check('sea label', msg.includes('(envío marítimo)'));
check('nothing pending → no message', digestLines([]).length === 0);
check('excluded orders absent', !/ORD-X/.test(msg));

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
