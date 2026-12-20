// Smoke test for lib/funnel-by-ad.ts (pure). Run: npx tsx scripts/smoke-funnel-by-ad.ts
import { adLabel, buildAdRows } from '../lib/funnel-by-ad';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean) {
  if (ok) pass++;
  else {
    fail++;
    console.error('FAIL:', name);
  }
}

check('no ad source', adLabel(null) === null);
check('organic source is not an ad', adLabel('organic | hola') === null);
check('headline', adLabel('ad | Panel solar 590 W | https://fb.me/x') === 'Panel solar 590 W');
check('template fallback', (adLabel('ad | template:waaree | (sin referral de Meta)') ?? '').startsWith('Plantilla waaree'));

const t = (d: number) => new Date(Date.UTC(2026, 11, d)).toISOString();
const convs = [
  { id: 'a', phone_number: '+1 (305) 555-0001', ad_source: 'ad | Panel | https://fb.me/1', created_at: t(18) },
  { id: 'b', phone_number: '+13055550002', ad_source: 'ad | Panel | https://fb.me/2', created_at: t(19) },
  { id: 'c', phone_number: '+13055550003', ad_source: 'ad | Oiikon | https://fb.me/3', created_at: t(19) },
  { id: 'd', phone_number: '+13055550004', ad_source: null, created_at: t(19) },
];
const msgs = [
  { conversation_id: 'a', role: 'user', content: 'hola' },
  { conversation_id: 'a', role: 'assistant', content: 'Aquí puede pedirlo: https://www.oiikon.com/cuba/waaree-elite-590w' },
  { conversation_id: 'a', role: 'user', content: 'ok' },
  { conversation_id: 'b', role: 'user', content: 'Ciego de Ávila' },
  { conversation_id: 'b', role: 'assistant', content: 'Por ahora no llegamos a Ciego de Ávila.' },
  { conversation_id: 'c', role: 'user', content: 'info' },
  { conversation_id: 'd', role: 'user', content: 'hola' },
];
const orders = [
  // buyer's phone only in sender_phone (Tienda Cuba), paid
  { customer_phone: '+5355550000', sender_phone: '3055550001', payment_status: 'paid', paid_at: t(19), created_at: t(19), is_test: false },
  // a test order must not count
  { customer_phone: '3055550003', sender_phone: null, payment_status: 'paid', paid_at: t(20), created_at: t(20), is_test: true },
  // an order from BEFORE the chat must not count
  { customer_phone: '3055550002', sender_phone: null, payment_status: 'paid', paid_at: t(10), created_at: t(10), is_test: false },
];
const rows = buildAdRows(convs, msgs, orders);
const panel = rows.find((r) => r.ad === 'Panel')!;
const oiikon = rows.find((r) => r.ad === 'Oiikon')!;
check('two ad rows, organic chat left out', rows.length === 2);
check('panel chats', panel.chats === 2);
check('panel wrote again', panel.wrote_again === 1);
check('panel got link (Cuba link counts)', panel.got_link === 1);
check('panel outside area', panel.outside_area === 1);
check('panel order matched by buyer phone', panel.orders === 1 && panel.paid === 1);
check('test order ignored', oiikon.orders === 0 && oiikon.paid === 0);
check('old order ignored', panel.orders === 1);
check('first/last chat', panel.first_chat === t(18) && panel.last_chat === t(19));

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
