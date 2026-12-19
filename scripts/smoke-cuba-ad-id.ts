/**
 * Smoke test: Sol recognizes a Tienda Cuba ad by its Meta ad ID (owner 2026-12-18),
 * so a chat stays in Cuba mode even when Meta rewords the ad text.
 * Run with: npx tsx scripts/smoke-cuba-ad-id.ts
 * Pure functions only — no Supabase, no Anthropic key needed.
 */
import { parseCubaAdIds, cubaAdIdMatches, isCubaAdSource, markCubaAdSource, parseCubaAdRules, cubaAdClickReason } from '../lib/cuba-store';
import { readFileSync } from 'fs';
import { detectLanguageFromHistory, formatLanguageLockForPrompt } from '../lib/language';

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

// ── 4. Owner rule 2026-12-19: Spanish ad chats are Cuba chats ──
const PHONE_AD = '120251236367410086';
const rulesOn = parseCubaAdRules([
  { setting_key: 'cuba_ad_ids', setting_value: `${WAAREE_AD},${PHONE_AD}` },
  { setting_key: 'cuba_ad_spanish_default', setting_value: 'true' },
]);
const rulesOff = parseCubaAdRules([{ setting_key: 'cuba_ad_ids', setting_value: WAAREE_AD }]);
check('rules: ids + spanish on', rulesOn.spanishDefault && rulesOn.idsRaw.includes(PHONE_AD));
check('rules: spanish off when row missing', rulesOff.spanishDefault === false);
check('rules: "TRUE " counts as on', parseCubaAdRules([{ setting_key: 'cuba_ad_spanish_default', setting_value: 'TRUE ' }]).spanishDefault);
check('rules: "false" is off', !parseCubaAdRules([{ setting_key: 'cuba_ad_spanish_default', setting_value: 'false' }]).spanishDefault);
const NEW_AD = '120299999999999999';
check('click: listed ad, English → id', cubaAdClickReason({ sourceType: 'ad', sourceId: WAAREE_AD, lang: 'en', rules: rulesOn }) === 'id');
check('click: unlisted ad, Spanish, rule on → spanish', cubaAdClickReason({ sourceType: 'ad', sourceId: NEW_AD, lang: 'es', rules: rulesOn }) === 'spanish');
check('click: unlisted ad, English, rule on → not Cuba', cubaAdClickReason({ sourceType: 'ad', sourceId: NEW_AD, lang: 'en', rules: rulesOn }) === null);
check('click: unlisted ad, Spanish, rule off → not Cuba', cubaAdClickReason({ sourceType: 'ad', sourceId: NEW_AD, lang: 'es', rules: rulesOff }) === null);
check('click: organic post (not an ad), Spanish → not Cuba', cubaAdClickReason({ sourceType: 'post', sourceId: NEW_AD, lang: 'es', rules: rulesOn }) === null);
check('click: no referral → not Cuba', cubaAdClickReason({ sourceType: null, sourceId: null, lang: 'es', rules: rulesOn }) === null);
check('click: settings unreadable → not Cuba', cubaAdClickReason({ sourceType: 'ad', sourceId: WAAREE_AD, lang: 'es', rules: null }) === null);
check('click: "AD" upper case still an ad', cubaAdClickReason({ sourceType: 'AD', sourceId: NEW_AD, lang: 'es', rules: rulesOn }) === 'spanish');

// Real first messages from the Dec 18–19 ad chats
const esFirst = detectLanguageFromHistory(['¡Hola! Quiero más información'], null);
const enFirst = detectLanguageFromHistory(['Hello! Can I get more info on this?'], null);
check('real: "¡Hola! Quiero más información" is Spanish', esFirst === 'es');
check('real: "Hello! Can I get more info on this?" is English', enFirst === 'en');
check('real: phone-ad Spanish chat → Cuba', cubaAdClickReason({ sourceType: 'ad', sourceId: NEW_AD, lang: esFirst, rules: rulesOn }) === 'spanish');

(async () => {
  // ── 5. Webhook wiring ──
  const route = readFileSync('app/api/webhook/route.ts', 'utf8');
  check('webhook: settings read only for ad clicks', route.includes("=== 'ad' ? await loadCubaAdRules() : null"));
  check('webhook: uses the detected language', /cubaAdClickReason\(\{[\s\S]*?lang: detectedLang,/.test(route));
  check('webhook: id/Spanish OR text makes it a Cuba ad', /const fromCubaAd =\s*cubaAdById \|\|\s*isCubaAdSource\(/.test(route));
  check('webhook: saved ad_source marked too', route.includes('cubaAdById || isCubaAdSource([r.headline, r.body, r.sourceUrl])'));
  check('webhook: language known before the Cuba check', route.indexOf('const detectedLang = detectLanguageFromHistory(') < route.indexOf('cubaAdClickReason({'));
  check('webhook: still gated by CUBA_WHATSAPP_ENABLED', route.includes('const cubaAdChat = cubaWhatsAppOn && fromCubaAd;'));

  // ── 5b. Owner 2026-12-19: Cuba chats answered only in Spanish ──
  check('spanish-only: reply language is Spanish in Cuba chats', route.includes("const replyLang: typeof detectedLang = cubaActive ? 'es' : detectedLang;"));
  check('spanish-only: Spanish language lock for Cuba chats', route.includes("const replyLanguageLock = cubaActive ? formatLanguageLockForPrompt('es') : languageLock;"));
  check('spanish-only: the model gets that lock', /replyLanguageLock,\s*firstContactDirective,/.test(route));
  check('spanish-only: business-rule decline in Spanish', route.includes("enforceCubaBusinessRule(cubaUserTexts, cleanMessage, 'es')"));
  check('spanish-only: AI disclosure follows the reply language', /m\.role === 'assistant'\),\s*replyLang\s*\);/.test(route));
  check('spanish-only: Cuba mode known before the lock is used', route.indexOf('const cubaActive = cubaStoreBlock.length > 0;') < route.indexOf('replyLanguageLock,'));
  check('spanish-only: Spanish lock text says ESPAÑOL', /ESPAÑOL|SPANISH/i.test(formatLanguageLockForPrompt('es')));

  // ── 6. Migrations ──
  const sql = readFileSync('supabase/migrations/20261218_cuba_ad_ids_setting.sql', 'utf8');
  check('migration: setting key', sql.includes("'cuba_ad_ids'"));
  check('migration: Waaree ad id', sql.includes(`'${WAAREE_AD}'`));
  check('migration: does not overwrite an existing row', sql.includes('where not exists'));
  const sql2 = readFileSync('supabase/migrations/20261219_cuba_ad_spanish_default.sql', 'utf8');
  check('migration 2: Spanish rule setting on', sql2.includes("'cuba_ad_spanish_default'") && sql2.includes("'true'"));
  check('migration 2: insert only if missing', sql2.includes('where not exists'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
