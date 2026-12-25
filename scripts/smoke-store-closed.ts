/** Smoke test: store closed (owner 2026-12-24). Run: npx tsx scripts/smoke-store-closed.ts */
import { isClosedJob, isExistingOrderMessage, parseStoreClosed, storeClosedReply, wasToldClosed } from '../lib/store-closed';

let fails = 0;
const check = (name: string, ok: boolean) => { console.log((ok ? '✅ ' : '❌ ') + name); if (!ok) fails += 1; };

check('switch on', parseStoreClosed([{ setting_value: 'true' }]));
check('switch off / missing / bad = open', !parseStoreClosed([{ setting_value: 'false' }]) && !parseStoreClosed([]) && !parseStoreClosed(null));
for (const t of ['mi pedido ORD-261221-2LKP1A', 'Ya pagué y no me ha llegado', 'quiero un reembolso', 'my order is late', 'I already paid', 'la garantía del equipo'])
  check(`existing order: ${t}`, isExistingOrderMessage(t));
for (const t of ['quiero hacer un pedido', 'precio del panel', 'cuánto cuesta la entrega', 'hola', 'I want to order one', 'hacen envíos a Holguín?'])
  check(`new sale: ${t}`, !isExistingOrderMessage(t));
const first = storeClosedReply({ text: 'precio del panel', lang: 'es', toldBefore: false, channel: 'whatsapp' });
check('says closed, no price, no link to buy', /cerró/.test(first.reply) && !/\$|oiikon\.com\/|disponible/.test(first.reply) && !first.existingOrder);
check('second time is the short text', storeClosedReply({ text: 'y la batería?', lang: 'es', toldBefore: true, channel: 'whatsapp' }).reply.length < first.reply.length);
check('English', /has closed/.test(storeClosedReply({ text: 'price?', lang: 'en', toldBefore: false, channel: 'web' }).reply));
check('order on web gives the ways to reach us', /info@oiikon\.com.*698-8477/.test(storeClosedReply({ text: 'mi pedido', lang: 'es', toldBefore: false, channel: 'web' }).reply));
check('remembers it told them', wasToldClosed([{ role: 'assistant', content: first.reply }]) && !wasToldClosed([{ role: 'user', content: first.reply }]));
for (const p of ['followups', 'sales-followup', 'marketing-publish', 'marketing-daily', 'comment-responder']) check(`stops: ${p}`, isClosedJob(`/api/cron/${p}`));
for (const p of ['order-alert', 'operator-outbox', 'delivery-alerts', 'supplier-order-message', 'handoff-reminder', 'cuba-deliveries']) check(`keeps: ${p}`, !isClosedJob(`/api/cron/${p}`));
check('webhook and chat are never skipped', !isClosedJob('/api/webhook') && !isClosedJob('/api/chat'));
console.log(fails ? `\n${fails} failed` : '\nall passed');
process.exit(fails ? 1 : 0);
