/**
 * Smoke test: products the store retired never reach Sol (owner 2026-12-20).
 * Run: npx tsx scripts/smoke-catalog-retired.ts
 */
import { readFileSync } from 'node:fs';
import { isRetiredProduct } from '../lib/supabase';

let fails = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = got === want;
  console.log((ok ? '✅ ' : '❌ ') + name);
  if (!ok) fails += 1;
}
check('hidden + out of stock = retired', isRetiredProduct({ active: false, availability: 'out_of_stock' }), true);
check('hidden + discontinued = retired', isRetiredProduct({ active: false, availability: 'discontinued' }), true);
check('hidden + coming soon = kept', isRetiredProduct({ active: false, availability: 'coming_soon' }), false);
check('active + out of stock = kept (Sol says it is out of stock)', isRetiredProduct({ active: true, availability: 'out_of_stock' }), false);
check('active + in stock = kept', isRetiredProduct({ active: true, availability: 'in_stock' }), false);
check('no store row = kept', isRetiredProduct(undefined), false);
const prompt = readFileSync('AGENT_PROMPT.md', 'utf8');
check('prompt names no panel SKU', /PANEL-100|PANEL-200|PANEL-300|WAAREE-570/.test(prompt), false);
check('prompt: panels only from the live catalog', prompt.includes('ONLY the ones in the live catalog'), true);
console.log(fails === 0 ? '\nall passed' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
