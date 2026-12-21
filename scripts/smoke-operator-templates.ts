/**
 * Owner 2026-12-21: approved templates so owner alerts arrive outside the
 * 24-hour WhatsApp window. Pure checks (no network, no database).
 * Run: npx tsx scripts/smoke-operator-templates.ts
 */
import { readFileSync } from 'fs';
import { handoffTemplate, orderTemplate, templateParam, money, ORDER_TEMPLATE, HANDOFF_TEMPLATE } from '@/lib/operator-templates';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

check('template names match the ones submitted to Meta', ORDER_TEMPLATE === 'oiikon_pedido_nuevo' && HANDOFF_TEMPLATE === 'oiikon_cliente_esperando');
const o = orderTemplate({ order_number: 'ORD-TEST-1', total: '399' });
check('order template: two variables, number then total', o.template === 'oiikon_pedido_nuevo' && o.params.length === 2 && o.params[0] === 'ORD-TEST-1' && o.params[1] === '$399.00');
check('order with no number or total still gives two variables', orderTemplate({ order_number: null, total: null }).params.every((p) => p.length > 0));
const h = handoffTemplate('+15550001111', 'cotización paneles\nsolares 14 x 590W');
check('hand-off template: one variable with phone and reason', h.template === 'oiikon_cliente_esperando' && h.params.length === 1 && h.params[0].startsWith('+15550001111, cotización'));
check('hand-off with no reason is just the phone', handoffTemplate('+15550001111', null).params[0] === '+15550001111');
check('variables never carry line breaks, tabs or double spaces', !/[\n\r\t]| {2}/.test(templateParam('a\n\nb\t c     d')));
check('variables are capped in length', templateParam('x'.repeat(500)).length === 120 && h.params[0].length <= 24 + 2 + 80);
check('an empty variable becomes a dash (Meta rejects empty ones)', templateParam('   ') === '—');
check('money formats two decimals', money(399) === '$399.00' && money('abc') === '—');

const lib = readFileSync('lib/operator-templates.ts', 'utf8');
check('the rejected alert is claimed before the template is sent', lib.indexOf(".insert({ alert_wamid: alertWamid, template: choice.template })") > 0 && lib.indexOf(".insert({ alert_wamid: alertWamid, template: choice.template })") < lib.indexOf('await sendMetaWhatsAppTemplate('));
check('kill switch exists', lib.includes('OPERATOR_TEMPLATES_ENABLED'));
const webhook = readFileSync('app/api/webhook/route.ts', 'utf8');
check('webhook sends the matching template on a 24-hour rejection', webhook.includes('sendTemplateForRejectedAlert(OPERATOR_PHONE, String(wamid'));
const sql = readFileSync('supabase/migrations/20261221_operator_template_pings.sql', 'utf8');
check('table: one row per rejected alert, row level security on', /alert_wamid TEXT PRIMARY KEY/.test(sql) && /ENABLE ROW LEVEL SECURITY/.test(sql));

console.log(`\n${pass}/${pass + fail} smoke tests passed.`);
if (fail) process.exit(1);
