/**
 * Owner 2026-12-21: WhatsApp notice for a new paid order.
 * Pure checks (no network, no database).
 * Run: npx tsx scripts/smoke-order-alert.ts
 */
import { readFileSync } from 'fs';
import { orderAlertLines, orderAlertSkipReason, ORDER_ALERT_MAX_AGE_MINUTES, type OrderForAlert } from '@/lib/order-alert';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

const now = new Date('2026-12-21T14:05:00Z');
const usa = (over: Partial<OrderForAlert> = {}): OrderForAlert => ({
  id: 'o1', order_number: 'ORD-TEST-1', total: '399.00', payment_status: 'paid', payment_method: 'stripe',
  paid_at: '2026-12-21T13:59:41Z', is_test: false, is_ship_to_cuba: false, customer_name: 'Cliente Prueba',
  items: [{ name: 'PECRON E1000LFP Portable Power Station 1800W 1024Wh', quantity: 1 }],
  shipping_address: { city: 'Van Nuys', state: 'CA', address: '1 Test St', phone: '5550001111', zipCode: '91405' },
  ...over,
});

check('a fresh paid order gets a notice', orderAlertSkipReason(usa(), now) === null);
check('test orders get none', orderAlertSkipReason(usa({ is_test: true }), now) === 'test order');
check('unpaid orders get none', orderAlertSkipReason(usa({ payment_status: 'pending' }), now) === 'not paid');
check('paid without a date gets none', orderAlertSkipReason(usa({ paid_at: null }), now) === 'no paid_at');
const old = new Date(now.getTime() - (ORDER_ALERT_MAX_AGE_MINUTES + 1) * 60_000).toISOString();
check('an order paid more than 3 hours ago is not announced late', orderAlertSkipReason(usa({ paid_at: old }), now) === 'paid too long ago');

const text = orderAlertLines(usa()).join('\n');
check('text has order number, total and payment method', text.includes('ORD-TEST-1') && text.includes('$399.00') && text.includes('stripe'));
check('text lists the product and quantity', text.includes('PECRON E1000LFP') && text.includes('× 1'));
check('text gives city and state for a U.S. order', text.includes('Destino: EE.UU. — Van Nuys, CA'));
check('text has NO street address, phone or zip', !text.includes('1 Test St') && !text.includes('5550001111') && !text.includes('91405'));
const cuba = orderAlertLines(usa({ is_ship_to_cuba: true, shipping_address: { municipality: 'Diez de Octubre', province: 'La Habana', street: 'Calle 1', phone: '55555555' } })).join('\n');
check('Cuba order shows municipality and province only', cuba.includes('Destino: Cuba — Diez de Octubre, La Habana') && !cuba.includes('Calle 1') && !cuba.includes('55555555'));
check('odd data never throws', orderAlertLines(usa({ items: null, shipping_address: null, total: null, customer_name: null })).length >= 4);

const route = readFileSync('app/api/cron/order-alert/route.ts', 'utf8');
check('route claims the order before sending', route.indexOf(".insert({ order_id: o.id, status: 'sending' })") > 0 && route.indexOf(".insert({ order_id: o.id, status: 'sending' })") < route.indexOf('await sendWhatsAppMessageWithId('));
check('route only READS the store orders table', !/from\('orders'\)\s*\.(update|insert|delete|upsert)/.test(route.replace(/\s+/g, ' ')) && !/\.from\('orders'\)[\s\S]{0,40}\.(update|insert|delete|upsert)\(/.test(route));
check('route requires the cron secret and has a kill switch', route.includes('CRON_SECRET') && route.includes('ORDER_ALERT_ENABLED'));
const vercel = JSON.parse(readFileSync('vercel.json', 'utf8'));
check('cron is scheduled every 2 minutes', (vercel.crons ?? []).some((c: { path: string; schedule: string }) => c.path === '/api/cron/order-alert' && c.schedule === '*/2 * * * *'));
const sql = readFileSync('supabase/migrations/20261221_operator_order_alerts.sql', 'utf8');
check('table: one row per order, row level security on', /order_id\s+UUID PRIMARY KEY/.test(sql) && /ENABLE ROW LEVEL SECURITY/.test(sql));

console.log(`\n${pass}/${pass + fail} smoke tests passed.`);
if (fail) process.exit(1);
