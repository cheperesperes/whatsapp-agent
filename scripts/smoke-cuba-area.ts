/**
 * Smoke test: Tienda Cuba delivery area = 30 km from La Salud + Centro Habana,
 * Guanabacoa, La Habana del Este; $10 per panel; Sol asks the municipality
 * before giving the delivery cost (owner 2026-12-18).
 * Run with: npx tsx scripts/smoke-cuba-area.ts — pure functions, no keys.
 */
import { formatCubaStoreBlock, formatCubaArrivalDirective, parseInCubaArea, type CubaStoreFacts } from '../lib/cuba-store';
import { readFileSync } from 'fs';

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`✅ ${name}`); } else { fail++; console.log(`❌ ${name} ${detail}`); }
}

const mig = readFileSync('supabase/migrations/20261218_cuba_area_la_salud_fee_per_panel.sql', 'utf8');
const raw = (mig.match(/select 'cuba_in_cuba_municipalities', '([^']+)'/) ?? [])[1] ?? '';
const area = parseInCubaArea(raw);
check('migration setting parses', !!area && area.length === 3);
const by = new Map((area ?? []).map((g) => [g.province, g.municipalities]));
check('La Habana: all 15', (by.get('La Habana') ?? []).length === 15);
check('La Habana includes the 3 added areas', ['Centro Habana', 'Guanabacoa', 'La Habana del Este'].every((m) => (by.get('La Habana') ?? []).includes(m)));
check('Mayabeque: 5 within 30 km', JSON.stringify(by.get('Mayabeque')) === JSON.stringify(['Batabanó', 'Bejucal', 'Melena del Sur', 'Quivicán', 'San José de las Lajas']));
check('Mayabeque: far municipalities out', !['Güines', 'Jaruco', 'Madruga', 'San Nicolás', 'Santa Cruz del Norte', 'Nueva Paz'].some((m) => (by.get('Mayabeque') ?? []).includes(m)));
check('Artemisa: 6 within 30 km', JSON.stringify(by.get('Artemisa')) === JSON.stringify(['Alquízar', 'Bauta', 'Caimito', 'Guanajay', 'Güira de Melena', 'San Antonio de los Baños']));
check('Artemisa: Artemisa/Mariel out', !['Artemisa', 'Mariel', 'Bahía Honda', 'Candelaria', 'San Cristóbal'].some((m) => (by.get('Artemisa') ?? []).includes(m)));
check('parser ignores junk', parseInCubaArea('x,,|y,La Habana|') === null);

// names must match cuba_zones spelling (checked against the live table on 2026-12-18)
const zones: Record<string, string[]> = {
  'La Habana': ['Arroyo Naranjo', 'Boyeros', 'Centro Habana', 'Cerro', 'Cotorro', 'Diez de Octubre', 'Guanabacoa', 'La Habana del Este', 'La Habana Vieja', 'La Lisa', 'Marianao', 'Playa', 'Plaza de la Revolución', 'Regla', 'San Miguel del Padrón'],
  Mayabeque: ['Batabanó', 'Bejucal', 'Güines', 'Jaruco', 'Madruga', 'Melena del Sur', 'Nueva Paz', 'Quivicán', 'San José de las Lajas', 'San Nicolás', 'Santa Cruz del Norte'],
  Artemisa: ['Alquízar', 'Artemisa', 'Bahía Honda', 'Bauta', 'Caimito', 'Candelaria', 'Guanajay', 'Güira de Melena', 'Mariel', 'San Antonio de los Baños', 'San Cristóbal'],
};
check('every listed municipality exists in cuba_zones', (area ?? []).every((g) => g.municipalities.every((m) => (zones[g.province] ?? []).includes(m))));

// SQL: per-panel fee + municipality check
const sqlCode = mig.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
check('SQL: fee per unit', sqlCode.includes('v_fee := coalesce(v_fee, 10) * (v_pan + v_oth);') && !sqlCode.includes('ceil(v_pan / 3.0)'));
check('SQL: municipality check', mig.includes("(v_zone.province || '|' || v_zone.municipality) = any (string_to_array(v_area, ','))"));
check('SQL: province fallback kept', mig.includes("setting_key = 'cuba_in_cuba_provinces'"));
check('SQL: v_area declared', mig.includes('v_fee numeric := 0; v_area text;'));

// Sol block
const facts: CubaStoreFacts = {
  items: [
    { sku: 'OIKN-WR-BIN08-580', name: 'Panel solar Waaree Elite 590 W', category: 'panel', cubaPrice: 115, status: 'in_stock', inCuba: true, url: 'https://www.oiikon.com/cuba/waaree-elite-590w' },
    { sku: 'F1000LFP', name: 'PECRON F1000LFP', category: 'kit', cubaPrice: 483.99, status: 'in_stock', inCuba: false, url: 'https://www.oiikon.com/cuba/pecron-f1000lfp' },
  ],
  seaDaysMin: 21, seaDaysMax: 45, seaFeeIncluded: true,
  provinces: ['La Habana', 'Mayabeque', 'Artemisa'], municipalities: 37,
  inCubaFee: 10, inCubaArea: area, zelleEnabled: false,
};
for (const ch of ['whatsapp', 'web'] as const) {
  const b = formatCubaStoreBlock(facts, { channel: ch, fromCubaAd: ch === 'whatsapp' });
  check(`${ch}: La Habana all municipalities`, b.includes('La Habana: todos sus municipios'));
  check(`${ch}: Mayabeque list`, b.includes('Mayabeque: Batabanó, Bejucal, Melena del Sur, Quivicán, San José de las Lajas'));
  check(`${ch}: Artemisa list`, b.includes('Artemisa: Alquízar, Bauta, Caimito, Guanajay, Güira de Melena, San Antonio de los Baños'));
  check(`${ch}: other municipalities refused`, b.includes('A cualquier otro municipio NO se entrega (tampoco al resto de Mayabeque o Artemisa)'));
  check(`${ch}: $10 per panel`, b.includes('la entrega a domicilio cuesta $10.00 por cada panel (otros productos: $10.00 por unidad)'));
  check(`${ch}: asks municipality before the cost`, b.includes('ANTES de dar el costo de entrega o de confirmar que llega, pregunta en qué municipio vive su familia'));
  check(`${ch}: ask as a sentence`, b.includes('"Dígame en qué municipio vive su familia y le confirmo la entrega y su costo."'));
  check(`${ch}: province only → ask municipality`, b.includes('Si dice solo la provincia (por ejemplo "Mayabeque" o "Artemisa"), pide el municipio'));
  check(`${ch}: no old "La Habana y Mayabeque" area text`, !b.includes('solo en La Habana y Mayabeque'));
  check(`${ch}: no per-3 wording`, !b.includes('por cada 3 paneles'));
  check(`${ch}: link in the same message once the municipality is in the area (owner 2026-12-19)`, b.includes('en ese mismo mensaje, pon el link de compra del producto que quiere'));
  check(`${ch}: no link when the municipality is outside`, b.includes('no llegamos a ese municipio y NO pongas link'));
}
const dir = formatCubaArrivalDirective({ fromCubaAd: true });
check('first reply: asks municipality for delivery + cost', dir.includes('pide el municipio para confirmar la entrega y su costo'));
check('first reply: no link yet', dir.includes('En este primer mensaje NO pongas link.'));

const digest = readFileSync('app/api/cron/hot-leads-digest/route.ts', 'utf8');
check('daily digest: test chats left out of open hand-offs', digest.includes(".eq('is_test', true)") && digest.includes('!testIds.has(h.conversation_id as string)'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
