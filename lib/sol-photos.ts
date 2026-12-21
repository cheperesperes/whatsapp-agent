// ============================================================
// Real photos Sol sends (owner 2026-12-21)
// ============================================================
// A customer asked for a photo of the Waaree panel and the owner wanted REAL
// photos, not the manufacturer drawing in the catalog. The owner supplied three
// (warehouse, 2026-03-26: front, back with the cables, wrapped pallet). People
// in the background, the shipping label and a handwritten tag on a nearby rack
// were blurred. They live in /public/sol-photos and are used ONLY for what Sol
// sends in chat, and only when the customer asks for a photo: the store page
// and marketing keep the catalog image.

import { getProductImages } from './supabase';

const SOL_PUBLIC_BASE = (
  process.env.SOL_PUBLIC_URL ?? 'https://whatsapp-agent-ebon-nine.vercel.app'
).replace(/\/+$/, '');

/** SKU (upper case) → real photos, most useful first. */
export const SOL_REAL_PHOTOS: Record<string, string[]> = {
  'OIKN-WR-BIN08-580': [
    '/sol-photos/waaree-590w-panel-front-real.jpg',
    '/sol-photos/waaree-590w-panel-back-real.jpg',
    '/sol-photos/waaree-590w-pallet-real.jpg',
  ],
};

/** Real photos for a SKU as absolute URLs, or [] when there are none. Pure. */
export function realPhotosFor(sku: string, max = 2): string[] {
  if (max <= 0) return [];
  const paths = SOL_REAL_PHOTOS[String(sku ?? '').trim().toUpperCase()] ?? [];
  return paths.slice(0, max).map((p) => `${SOL_PUBLIC_BASE}${p}`);
}

/** What Sol sends for a SKU: the real photos when we have them, else the catalog images. */
export async function getSolPhotos(sku: string, max = 2): Promise<string[]> {
  const real = realPhotosFor(sku, max);
  if (real.length > 0) return real;
  return getProductImages(sku, max);
}
