/**
 * Owner 2026-12-21: Sol sends REAL photos of the Waaree panel.
 * Pure checks (no network, no database).
 * Run: npx tsx scripts/smoke-sol-photos.ts
 */
import { existsSync, readFileSync, statSync } from 'fs';
import { realPhotosFor, SOL_REAL_PHOTOS } from '@/lib/sol-photos';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

const waaree = realPhotosFor('oikn-wr-bin08-580');
const waaree3 = realPhotosFor('OIKN-WR-BIN08-580', 3);
check('Waaree panel has three real photos; two by default (SKU matched in any case)', waaree.length === 2 && waaree3.length === 3);
check('order: front, back, pallet', /panel-front-real\.jpg$/.test(waaree3[0] ?? '') && /panel-back-real\.jpg$/.test(waaree3[1] ?? '') && /pallet-real\.jpg$/.test(waaree3[2] ?? ''));
check('URLs are absolute https', waaree.every((u) => u.startsWith('https://')));
check('max = 1 returns only the first', realPhotosFor('OIKN-WR-BIN08-580', 1).length === 1);
check('max = 0 returns nothing', realPhotosFor('OIKN-WR-BIN08-580', 0).length === 0);
check('a product with no real photos returns none', realPhotosFor('F1000LFP').length === 0);
for (const paths of Object.values(SOL_REAL_PHOTOS)) {
  for (const p of paths) {
    const f = `public${p}`;
    check(`file exists and is a JPEG under 5 MB: ${p}`, existsSync(f) && statSync(f).size < 5_000_000 && /\.jpe?g$/.test(p));
  }
}
const mw = readFileSync('middleware.ts', 'utf8');
check('middleware lets .jpg files through without a login (WhatsApp must fetch them)', mw.includes('svg|png|jpg|jpeg|gif|webp'));
const webhook = readFileSync('app/api/webhook/route.ts', 'utf8');
const chat = readFileSync('app/api/chat/route.ts', 'utf8');
check('WhatsApp and website chat both use getSolPhotos', webhook.includes('getSolPhotos(sku, want)') && chat.includes('getSolPhotos(sku, Math.max(1, realPhotosFor(sku, MAX_IMAGES_PER_REPLY).length))'));
const marketing = readFileSync('app/api/cron/marketing-daily/route.ts', 'utf8');
check('WhatsApp may send all real photos of a single product', webhook.includes('Math.max(perSku, realPhotosFor(sku, TOTAL_IMAGE_CAP_PER_REPLY).length)'));
check('marketing keeps the catalog image', marketing.includes('getProductImages(') && !marketing.includes('getSolPhotos'));

console.log(`\n${pass}/${pass + fail} smoke tests passed.`);
if (fail) process.exit(1);
