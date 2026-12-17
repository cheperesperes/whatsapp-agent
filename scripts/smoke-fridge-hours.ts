/**
 * Owner rule 2026-12-17: one fridge-runtime answer per station.
 * Run: npx tsx scripts/smoke-fridge-hours.ts
 */
import { fridgeHoursRange, formatProductCatalogForPrompt } from '@/lib/supabase';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

const f = fridgeHoursRange(960);
check('F1000LFP 960 Wh → 8–12 h (owner-approved)', !!f && f.low === 8 && f.high === 12);
check('unknown capacity → null', fridgeHoursRange(null) === null && fridgeHoursRange(0) === null);
const big = fridgeHoursRange(3072);
check('3,072 Wh → 27–40 h', !!big && big.low === 27 && big.high === 40);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const station: any = { sku: 'F1000LFP', name: 'PECRON F1000LFP - 1500W 960Wh LiFePO4', brand: 'PECRON', category: 'kit', in_stock: true, stock_quantity: 5, sell_price: 369, original_price: null, discount_percentage: 0, battery_capacity_wh: 960, output_watts: 1500, peak_watts: 3000, solar_input_watts: 600, weight_lbs: 23.9 };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const small: any = { ...station, sku: 'E500LFP', name: 'PECRON E500LFP', battery_capacity_wh: 576, output_watts: 600 };
const out = formatProductCatalogForPrompt([station, small]);
check('catalog line shows "nevera sola ~8–12 h" for the F1000LFP', out.split('\n').some((l) => l.includes('F1000LFP') && l.includes('nevera sola ~8–12 h')));
check('no fridge hours for a 600 W unit', !out.split('\n').some((l) => l.includes('E500LFP') && l.includes('nevera sola')));

console.log(fail === 0 ? `\n${pass}/${pass} smoke tests passed.` : `\n${pass} passed, ${fail} FAILED.`);
process.exit(fail === 0 ? 0 : 1);
