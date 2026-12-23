/**
 * Smoke test: discontinued, pre-order and 12 V rules, and U.S. buyers in a Cuba
 * chat (owner 2026-12-23). Run: npx tsx scripts/smoke-discontinued.ts
 */
import { readFileSync } from 'node:fs';
import { formatProductCatalogForPrompt, restockableSkus } from '../lib/supabase';
import { validateSolReply } from '../lib/validate-reply';
import { stockLabel, US_BUYER_IN_CUBA_CHAT } from '../lib/learning';
import type { AgentProduct } from '../lib/types';

let fails = 0;
function check(name: string, ok: boolean) {
  console.log((ok ? '✅ ' : '❌ ') + name);
  if (!ok) fails += 1;
}
const mk = (sku: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ sku, name: `PECRON ${sku}`, category: 'kit', sell_price: 399, in_stock: status === 'in_stock', availability_status: status, slug: sku.toLowerCase(), ...extra }) as unknown as AgentProduct;
const line = (p: AgentProduct) => formatProductCatalogForPrompt([p]);

const gone = line(mk('E1000LFP', 'discontinued'));
check('discontinued: says DESCONTINUADO', gone.includes('🚫 DESCONTINUADO'));
check('discontinued: no sold-out mark, pre-order mark or link', !gone.includes('⛔ AGOTADO') && !gone.includes('🛒') && !gone.includes('oiikon.com/product'));
check('discontinued battery is not a special order', !line(mk('X-BAT', 'discontinued', { category: 'battery' })).includes('POR ENCARGO'));
check('out of stock keeps its mark', line(mk('A', 'out_of_stock')).includes('⛔ AGOTADO TEMPORALMENTE'));
const late = line(mk('F3000LFP', 'pre_order', { expected_availability_date: '2026-07-19T00:00:00+00:00' }));
check('pre-order: sellable, and a past date is never shown', late.includes('🛒 PRE-ORDEN') && !late.includes('19 de julio') && late.includes('NO prometas fecha exacta'));
check('pre-order: a future date is shown as an estimate', line(mk('F5000LFP', 'pre_order', { expected_availability_date: '2099-01-20T00:00:00+00:00' })).includes('20 de enero'));

const list = restockableSkus([mk('E1000LFP', 'discontinued'), mk('A', 'out_of_stock')]);
check('restock list: never a discontinued model', !list.has('E1000LFP') && list.has('A'));

const cat = [mk('E1000LFP', 'discontinued'), mk('X-BAT', 'discontinued', { category: 'battery' })];
const pitch = validateSolReply('Le recomiendo la E1000LFP a $399.', cat);
check('a discontinued pitch is dropped', pitch.blockedSkus.includes('E1000LFP'));
check('a discontinued battery pitch is dropped too', validateSolReply('La X-BAT cuesta $399.', cat).blockedSkus.includes('X-BAT'));
for (const t of ['La E1000LFP está descontinuada; costaba $399.', 'The E1000LFP ($399) has been discontinued.']) {
  check(`honest answer kept: ${t}`, validateSolReply(t, cat).text === t);
}

const pre = 'La F3000LFP está en preorden: $899.00.\n\nhttps://oiikon.com/product/energia-portatile3000lfp';
const preOut = validateSolReply(pre, [mk('F3000LFP', 'pre_order')]);
check('pre-order answer with price and link is not erased', preOut.text === pre && preOut.blockedSkus.length === 0);
check('sold-out pitch is still dropped', validateSolReply('La A1500 cuesta $399.', [mk('A1500', 'out_of_stock')]).blockedSkus.includes('A1500'));
check('catalog: pre-order must be said', late.includes('di SIEMPRE que es preorden'));

check('coach: labels', stockLabel(false, 'pre_order').includes('PREORDEN') && stockLabel(false, 'discontinued').includes('DESCONTINUADO') && stockLabel(false, 'out_of_stock') === ' · AGOTADO' && stockLabel(true, 'in_stock') === '');
check('coach: free U.S. shipping is a real rule', US_BUYER_IN_CUBA_CHAT.includes('envío gratis a los 48 estados'));
const coach = readFileSync('lib/learning.ts', 'utf8');
check('coach: used in the review and in the pick', coach.split('${US_BUYER_IN_CUBA_CHAT}').length === 3);

const prompt = readFileSync('AGENT_PROMPT.md', 'utf8');
check('prompt: F3000LFP not described as in stock', !/F3000LFP`[^\n]*, IN STOCK/.test(prompt));
check('prompt: E2000LFP no longer in the lineup or proof videos', !/^- `E2000LFP`/m.test(prompt) && !prompt.includes('F5000LFP, E2000LFP'));
check('prompt: 12 V rule', prompt.includes('**12-VOLT EQUIPMENT') && prompt.includes('Never ask "110 or 220?"'));
console.log(fails === 0 ? '\nall passed' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
