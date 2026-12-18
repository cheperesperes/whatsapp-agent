/**
 * Smoke test: Sol recognizes a Tienda Cuba ad by its Meta ad ID (owner 2026-12-18),
 * so a chat stays in Cuba mode even when Meta rewords the ad text.
 * Run with: npx tsx scripts/smoke-cuba-ad-id.ts
 * Pure functions only — no Supabase, no Anthropic key needed.
 */
import { parseCubaAdIds, cubaAdIdMatches, isCubaAdId, isCubaAdSource, markCubaAdSource } from '../lib/cuba-store';
import { readFileSync } from 'fs';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`✅ ${name}`); }
  else { fail++; console.log(`❌ ${name} ${detail}`); }
}

const WAAREE_AD = '120253899342030130';

// ── 1. Parsing the owner's list ──
check('parse: one id', parseCubaAdIds(WAAREE_AD).has(WAAREE_AD));
check('parse: comma + spaces', parseCubaAdIds(` ${WAAREE_AD}, 120000000000000001 ,`).size === 2);
check('parse: newline separated', parseCubaAdIds(`${WAAREE_AD}\n120000000000000001`).size === 2);
check('parse: non-digits ignored', parseCubaAdIds('abc, 12ab34, ' + WAAREE_AD).size === 1);
check('parse: empty / null', parseCubaAdIds('').size === 0 && parseCubaAdIds(null).size === 0);

// ── 2. Matching a click ──
check('match: listed ad', cubaAdIdMatches(WAAREE_AD, WAAREE_AD));
check('match: listed among others', cubaAdIdMatches(WAAREE_AD, `999999999, ${WAAREE_AD}`));
check('match: other ad', !cubaAdIdMatches('120253899342030131', WAAREE_AD));
check('match: no source id (not an ad)', !cubaAdIdMatches(null, WAAREE_AD));
check('match: empty list', !cubaAdIdMatches(WAAREE_AD, ''));
check('match: partial id does not count', !cubaAdIdMatches('1202538993', WAAREE_AD));
check('match: id with spaces trimmed', cubaAdIdMatches(` ${WAAREE_AD} `, WAAREE_AD));

// ── 3. The reason for the change: reworded text without a Cuba word ──
const reworded = 'Panel solar bifacial a $115 con entrega a domicilio. Escríbenos.';
check('reworded text alone is NOT recognized', !isCubaAdSource([reworded, 'Panel solar 590 W — $115', null]));
check('…but the ad id is', cubaAdIdMatches(WAAREE_AD, WAAREE_AD));
check('saved ad_source gets the cuba marker', /\| cuba$/.test(markCubaAdSource('ad | Panel solar 590 W — $115 | https://fb.me/x', true) ?? ''));

// ── 4. No database read when the message is not from an ad ──
(async () => {
  check('isCubaAdId: null source id → false (no DB read)', (await isCubaAdId(null)) === false);
  check('isCubaAdId: non-numeric → false (no DB read)', (await isCubaAdId('post_123')) === false);

  // ── 5. Webhook wiring ──
  const route = readFileSync('app/api/webhook/route.ts', 'utf8');
  check('webhook: reads the ad id from the referral', route.includes('await isCubaAdId(parsed.referral?.sourceId)'));
  check('webhook: id OR text makes it a Cuba ad', /const fromCubaAd =\s*cubaAdById \|\|\s*isCubaAdSource\(/.test(route));
  check('webhook: saved ad_source marked by id too', route.includes('cubaAdById || isCubaAdSource([r.headline, r.body, r.sourceUrl])'));
  check('webhook: still gated by CUBA_WHATSAPP_ENABLED', route.includes('const cubaAdChat = cubaWhatsAppOn && fromCubaAd;'));

  // ── 6. Migration ──
  const sql = readFileSync('supabase/migrations/20261218_cuba_ad_ids_setting.sql', 'utf8');
  check('migration: setting key', sql.includes("'cuba_ad_ids'"));
  check('migration: Waaree ad id', sql.includes(`'${WAAREE_AD}'`));
  check('migration: does not overwrite an existing row', sql.includes('where not exists'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
