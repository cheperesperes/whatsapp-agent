import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { conductDailyResearch } from '@/lib/marketing/research';
import { generateMarketingContent, validateContent } from '@/lib/marketing/content';
import { loadProductSlugs, productPageUrl } from '@/lib/marketing/links';
import { createProductReviewVideo } from '@/lib/marketing/heygen';
import { createProductVideo as createHiggsfieldVideo } from '@/lib/marketing/higgsfield';

// Video provider switch. 'heygen' (default) = talking-avatar video reading the
// script. 'higgsfield' = cinematic product-motion clip from the product image
// (needs HIGGSFIELD_API_KEY). Reversible — flip back by unsetting the env.
const VIDEO_PROVIDER = (process.env.VIDEO_PROVIDER ?? 'heygen').toLowerCase();
import {
  createCampaign,
  updateCampaign,
  createContent,
  updateContent,
  getCampaignByDate,
  getCampaignById,
  upsertFacebookGroups,
  getContentLearningSignals,
  tidyCampaignQueue,
} from '@/lib/marketing/db';
import { loadMemory, consolidateMemory, formatMemoryForPrompt } from '@/lib/marketing/memory';
import { createServiceClient, getProductImages, loadActiveOffers, loadProductCosts, applyLivePricing } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const runtime = 'nodejs';
export const maxDuration = 120;

// Pick the background by content angle. 'gradient' = clean premium studio
// gradient (deterministic, with floor reflection) — the default + safest look;
// 'blackout'/'rv' = pre-vetted AI lifestyle scenes in /public/marketing-scenes.
// The real product is always composited on top (pixel-perfect).
function pickSceneForCategory(category: string | null): 'gradient' | 'blackout' | 'rv' {
  if (category === 'apagones' || category === 'familia') return 'blackout';
  if (category === 'instalacion') return 'rv';
  return 'gradient'; // producto, baterias, educacion, tips, null
}

async function isAuthorized(req: NextRequest): Promise<boolean> {
  // Path 1: Vercel cron — Bearer CRON_SECRET
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) {
    return true;
  }

  // Path 2: dashboard button — authenticated Supabase user via session cookie
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (supabaseUrl && supabaseAnonKey) {
    const sb = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: { getAll: () => req.cookies.getAll(), setAll: () => {} },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (user) return true;
  }

  // Local dev without CRON_SECRET — allow
  if (!secret && process.env.VERCEL_ENV !== 'production') return true;

  return false;
}

export async function GET(req: NextRequest) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const enabled = (process.env.MARKETING_CRON_ENABLED ?? 'true').toLowerCase() !== 'false';
  if (!enabled) {
    return NextResponse.json({ ok: false, reason: 'MARKETING_CRON_ENABLED=false' }, { status: 503 });
  }

  // Weekly plan: `days_ahead=N` (1–10) prepares the post FOR a future day. It lands as
  // `pending_approval` with that date, waits on the weekly approval screen, and is
  // published by /api/cron/marketing-publish on its day — no "reply SI" prompt.
  const aheadRaw = Number(req.nextUrl.searchParams.get('days_ahead') ?? '0');
  const daysAhead = Number.isInteger(aheadRaw) && aheadRaw >= 1 && aheadRaw <= 10 ? aheadRaw : 0;
  const scheduled = daysAhead > 0;
  // (Named `today` historically: it is the campaign's date.)
  const today = new Date(Date.now() + daysAhead * 86_400_000).toISOString().split('T')[0];
  const runId = `marketing-${today}`;
  const startedAt = Date.now();
  const force = req.nextUrl.searchParams.get('force') === 'true';
  const categoryParam = req.nextUrl.searchParams.get('category');
  const validCategories = ['educacion', 'tips', 'instalacion', 'baterias', 'apagones', 'familia', 'producto', 'oferta', 'personalizado'] as const;
  const category = validCategories.find((v) => v === categoryParam) ?? null;
  const productSkuParam = req.nextUrl.searchParams.get('product_sku')?.trim() ?? '';
  const productSku = productSkuParam ? productSkuParam.toUpperCase() : null;
  const guidanceParam = req.nextUrl.searchParams.get('guidance')?.trim() ?? '';
  const guidance = guidanceParam ? guidanceParam.slice(0, 2000) : null;
  // Operator-chosen coupon for the 🏷️ Oferta angle. The generator validates it
  // margin-safely against the active offers (and falls back to the auto-best if
  // it doesn't qualify), so an arbitrary client value can never bypass margin.
  const couponParam = req.nextUrl.searchParams.get('coupon')?.trim() ?? '';
  const couponCode = couponParam ? couponParam : null;

  // Language of THIS campaign. Default 'es' so the scheduled cron and any
  // legacy callers behave exactly as before. The dashboard sends 'en' for the
  // English variant. Video (HeyGen, the costly step) is only produced for the
  // primary language to keep cost at one video/day.
  const langParam = req.nextUrl.searchParams.get('language');
  const language: 'es' | 'en' = langParam === 'en' ? 'en' : 'es';
  const PRIMARY_LANGUAGE: 'es' | 'en' = 'es';

  // Media format selector: 'image' (text + product photo, fast/cheap), 'video'
  // (Higgsfield/HeyGen clip), or 'both'.
  // NO VIDEOS (owner decision 2026-12-14, with the hands-off auto-publish):
  // the automatic system is image-only. Video generation is DISABLED unless
  // MARKETING_VIDEOS_ENABLED=true is set — even an explicit media=video call
  // falls back to image while the switch is off. Default media is 'image'.
  const videosEnabled = (process.env.MARKETING_VIDEOS_ENABLED ?? 'false').toLowerCase() === 'true';
  const mediaParam = req.nextUrl.searchParams.get('media');
  let media: 'image' | 'video' | 'both' =
    mediaParam === 'video' || mediaParam === 'both' ? mediaParam : 'image';
  if (!videosEnabled) media = 'image';
  const makeVideo = (media === 'video' || media === 'both') && language === PRIMARY_LANGUAGE;
  // AI scene image (Higgsfield Soul) for image/both campaigns. Language-agnostic
  // (a visual), generated for ES + EN. Non-blocking: it never gates the campaign.
  const makeImage = media === 'image' || media === 'both';

  // Multi-campaign-per-day: the dashboard can launch unlimited posts.
  //  • new=true        → ALWAYS create a fresh campaign (operator "Run new campaign")
  //  • force=true       → regenerate a SPECIFIC existing campaign in place
  //  • neither          → scheduled-cron behavior: one idempotent post per (date,language)
  const wantNew = req.nextUrl.searchParams.get('new') === 'true';

  // Keep the approval queue honest before adding to it (expire stale approvals, settle stuck publishes).
  const tidy = await tidyCampaignQueue();
  if (tidy.expired || tidy.settled) console.log(`[marketing-daily] queue tidy: expired=${tidy.expired} settled=${tidy.settled}`);

  // When regenerating a specific campaign, the dashboard passes its id so we
  // target exactly that row (instead of "today's" first match).
  const targetId = req.nextUrl.searchParams.get('campaign_id')?.trim() || null;

  // The cron (and legacy callers) still de-dupe per (date,language). A manual
  // "Run new campaign" (new=true) bypasses that and always inserts a new row.
  let existing = targetId
    ? await getCampaignById(targetId)
    : wantNew
      ? null
      : await getCampaignByDate(today, language);

  if (existing && !force && !wantNew && !['failed'].includes(existing.status)) {
    return NextResponse.json({
      ok: true,
      skipped: true,
      reason: `Campaign for ${today} already exists (status: ${existing.status})`,
      campaign_id: existing.id,
    });
  }

  // force=true → reset existing campaign in place (drop content, reset status)
  if (existing && force) {
    const sb = createServiceClient();
    await sb.from('marketing_content').delete().eq('campaign_id', existing.id);
    await sb.from('marketing_performance').delete().eq('campaign_id', existing.id);
  }

  let campaignId = existing?.id ?? '';

  try {
    // ── Step 1: Create or reset campaign record ────────────────────────────
    if (!existing) {
      const campaign = await createCampaign(today, category, language);
      campaignId = campaign.id;
    } else {
      // Retry failed / force-regenerate
      campaignId = existing.id;
      await updateCampaign(campaignId, {
        status: 'researching',
        error_message: null,
        daily_theme: null,
        product_sku: null,
        research_brief: null,
        category,
      });
    }

    // ── Personalizado: operator-authored post — NO research, NO AI rewrite ──
    // The operator's EXACT text (passed as `guidance`) becomes the Facebook +
    // Instagram post. Used for announcements / notices where wording must be
    // verbatim. The post lands as `pending_approval`, immediately editable from
    // the dashboard (✏️ Editar) and publishable via the normal approve flow;
    // the operator can also attach their own image with the card's upload button.
    if (category === 'personalizado') {
      const postText = (guidance ?? '').trim();
      if (!postText) {
        await updateCampaign(campaignId, {
          status: 'failed',
          error_message: 'Post personalizado vacío: escribe el texto del post en el cuadro de texto.',
        });
        return NextResponse.json(
          { ok: false, error: 'Post personalizado vacío — escribe el texto del post en el cuadro de texto.', campaign_id: campaignId },
          { status: 400 },
        );
      }
      const theme = (postText.split('\n').find((l) => l.trim()) || 'Post personalizado').trim().slice(0, 80);
      await createContent(campaignId, {
        facebook_post: postText,
        instagram_caption: postText,
        video_status: 'skipped',
      });
      await updateCampaign(campaignId, {
        status: 'pending_approval',
        daily_theme: theme,
        error_message: null,
      });
      try {
        const { sendMarketingPreview } = await import('@/lib/marketing/notify');
        if (!scheduled) await sendMarketingPreview(campaignId, null);
      } catch {}
      return NextResponse.json({
        ok: true,
        run_id: runId,
        campaign_id: campaignId,
        status: 'pending_approval',
        mode: 'personalizado',
        theme,
        duration_ms: Date.now() - startedAt,
      });
    }

    // ── Step 2: Consolidate memory from previous campaigns ─────────────────
    await consolidateMemory();
    const memory = await loadMemory();
    const memoryPrompt = formatMemoryForPrompt(memory);

    // ── Step 3: Research ───────────────────────────────────────────────────
    console.log(`[marketing-daily] ${runId} — conducting research`);
    await updateCampaign(campaignId, { status: 'researching' });

    const { brief, facebookGroups } = await conductDailyResearch();

    // Persist newly discovered groups
    await upsertFacebookGroups(facebookGroups);

    // Augment brief with memory
    const fullBrief = memoryPrompt ? `${brief}\n\n${memoryPrompt}` : brief;

    await updateCampaign(campaignId, {
      status: 'generating',
      research_brief: brief,
    });

    // ── Step 4: Load products ──────────────────────────────────────────────
    const sb = createServiceClient();
    const { data: catalogProducts } = await sb
      .from('agent_product_catalog')
      .select('sku, name, category, brand, battery_capacity_wh, battery_capacity_ah, output_watts, sell_price, original_price, discount_percentage, cuba_total_price, ideal_for')
      .eq('in_stock', true)
      .order('sku');

    // Offer LIVE prices — overlay the real storefront price READ-ONLY (never
    // write price columns; the two tables differ on purpose). Same helper the
    // dashboard picker uses, so the post and the picker always agree. Drops
    // storefront-OOS SKUs; keeps the catalog price for any SKU with no live row.
    const products = await applyLivePricing(catalogProducts ?? [], { dropOutOfStock: true });

    // ── Product-free fallback (owner 2026-12-14, hands-off mode) ───────────
    // With an empty sellable catalog, EVERY post is product-free (educational /
    // community — no product, no price, no product link). With a thin catalog
    // (1–2 sellable products) alternate by date so the same product isn't
    // featured four times a week. An explicit product_sku request (dashboard)
    // always gets its product post.
    const dayIdx = Math.floor(Date.parse(`${today}T12:00:00Z`) / 86_400_000);
    const noProduct =
      !productSku && (products.length === 0 || (products.length < 3 && dayIdx % 2 === 1));
    // A product-free day can't run a 'producto'/'oferta' angle — rotate a
    // value angle instead.
    const NO_PRODUCT_CATEGORIES = ['educacion', 'tips', 'apagones', 'familia'] as const;
    const effectiveCategory =
      noProduct && (!category || category === 'producto' || category === 'oferta')
        ? NO_PRODUCT_CATEGORIES[dayIdx % NO_PRODUCT_CATEGORIES.length]
        : category;
    if (noProduct) console.log(`[marketing-daily] ${runId} — product-free post (sellable=${products.length}, category=${effectiveCategory})`);

    if (!noProduct && products.length === 0) {
      throw new Error('No live in-stock products found');
    }

    // Give each product its REAL page address (slug URL in this post's language) —
    // /product/<sku> does not exist on the storefront.
    const slugBySku = await loadProductSlugs();
    for (const p of products as Array<{ sku: string; url?: string | null }>) {
      p.url = productPageUrl(slugBySku[p.sku.toUpperCase()], language);
    }

    // ── Step 5: Generate content + compliance check ────────────────────────
    // Learn before generating: feed recent posts (avoid repeats) + our best
    // performers (emulate what engaged). Degrades to empty on no history.
    console.log(`[marketing-daily] ${runId} — generating content`);
    const learning = await getContentLearningSignals().catch(() => ({ recent: [], top: [] }));
    // Validate coupons margin-safely (same logic Sol uses): the generator may
    // only mention the ONE applicable, margin-safe code per product — or none.
    // Cost is used solely to gate margin and never enters the prompt.
    const [offers, costBySku] = await Promise.all([
      loadActiveOffers().catch(() => []),
      loadProductCosts().catch(() => ({})),
    ]);
    const content = await generateMarketingContent(fullBrief, products, effectiveCategory, {
      productSku,
      guidance,
      language,
      recent: learning.recent,
      top: learning.top,
      offers,
      costBySku,
      couponCode,
      forDate: today,
      noProduct,
    });

    // ── Deterministic product enforcement (owner 2026-12-14) ───────────────
    // Found live: the Sunday run assigned the only sellable product but the
    // model drifted to sold-out models it remembered from the post history
    // (E1500/E2400 with old prices). The prompt alone can't be trusted — fail
    // the campaign at generation when the post features anything unsellable,
    // so nothing inaccurate even enters the queue.
    {
      const sellableSkus = new Set(products.map((p) => p.sku.toUpperCase()));
      const postText = `${content.facebook_post}\n${content.instagram_caption}`;
      const productLinks = postText.match(/https?:\/\/(?:www\.)?oiikon\.com(?:\/[a-z]{2})?\/product\/[^\s)\]"'<]+/gi) ?? [];
      const slugToSku = new Map(
        Object.entries(slugBySku).map(([sku, slug]) => [String(slug).toLowerCase(), sku])
      );
      let enforcementError: string | null = null;
      if (noProduct) {
        if (productLinks.length > 0) enforcementError = `post sin producto contiene un link de producto: ${productLinks[0]}`;
      } else {
        if (content.product_sku && !sellableSkus.has(content.product_sku.toUpperCase())) {
          enforcementError = `el modelo eligió un producto NO vendible: ${content.product_sku}`;
        }
        for (const link of enforcementError ? [] : productLinks) {
          const slug = link.split('/product/')[1]?.split(/[?#]/)[0]?.replace(/\/+$/, '').toLowerCase() ?? '';
          const sku = slugToSku.get(slug);
          if (!sku || !sellableSkus.has(sku.toUpperCase())) {
            enforcementError = `link a un producto no vendible o desconocido: ${slug || link}`;
            break;
          }
        }
      }
      if (enforcementError) {
        console.warn(`[marketing-daily] ${runId} — ENFORCEMENT: ${enforcementError}`);
        await updateCampaign(campaignId, {
          status: 'failed',
          error_message: `No generada (control de exactitud): ${enforcementError}`,
        });
        return NextResponse.json({ ok: false, run_id: runId, error: enforcementError }, { status: 422 });
      }
    }

    const warnings = validateContent(content);
    if (warnings.length > 0) {
      console.warn(`[marketing-daily] ${runId} — compliance warnings:`, warnings);
    }

    await updateCampaign(campaignId, {
      status: 'creating_video',
      daily_theme: content.daily_theme,
      product_sku: content.product_sku,
      error_message: warnings.length > 0 ? `⚠️ Revisión recomendada: ${warnings.join(' · ')}` : null,
    });

    // ── Step 6: Save content to DB ─────────────────────────────────────────
    await createContent(campaignId, {
      facebook_post: content.facebook_post,
      instagram_caption: content.instagram_caption,
      google_ad_headlines: content.google_ad_headlines,
      google_ad_descriptions: content.google_ad_descriptions,
      youtube_script: content.youtube_script,
      youtube_title: content.youtube_title,
      youtube_description: content.youtube_description,
      youtube_tags: content.youtube_tags,
      video_status: 'pending',
    });

    // ── Step 6a: Composite product ad (REAL product photo + scene) ─────────
    // Pixel-perfect by construction: the PRODUCT is the real catalog photo (cut
    // out), composited onto a pre-vetted scene background — AI never redraws the
    // product (that's what garbled it). Fully deterministic + synchronous.
    // Degrades to the stock product photo on any failure.
    if (makeImage && content.product_sku) {
      try {
        const refImgs = await getProductImages(content.product_sku, 1);
        if (refImgs.length === 0) {
          await updateContent(campaignId, { image_status: 'skipped' });
        } else {
          const { cutoutWhiteBg, composeProductOnScene, makeGradientScene } = await import('@/lib/marketing/compose');
          const { uploadMarketingImage } = await import('@/lib/supabase');
          const prodBuf = Buffer.from(await (await fetch(refImgs[0])).arrayBuffer());
          const cutout = await cutoutWhiteBg(prodBuf);
          // Background by angle: 'gradient' = clean premium studio gradient (with
          // floor reflection); 'blackout'/'rv' = pre-vetted AI lifestyle scenes
          // from /public/marketing-scenes, fetched from this app's deployment URL.
          const sceneName = pickSceneForCategory(effectiveCategory);
          let sceneBuf: Buffer | null = null;
          let reflect = false;
          if (sceneName === 'gradient') {
            sceneBuf = await makeGradientScene();
            reflect = true;
          } else {
            const appUrl = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '';
            if (appUrl) {
              try {
                const sr = await fetch(`${appUrl}/marketing-scenes/${sceneName}.jpg`);
                if (sr.ok) sceneBuf = Buffer.from(await sr.arrayBuffer());
              } catch { /* fall back below */ }
            }
            if (!sceneBuf) { sceneBuf = await makeGradientScene(); reflect = true; }
          }
          const composed = await composeProductOnScene(sceneBuf, cutout, {
            brightness: reflect ? 1.0 : 0.86,
            reflect,
          });
          const url = await uploadMarketingImage(`${campaignId}.jpg`, composed);
          if (url) {
            await updateContent(campaignId, { image_url: url, image_status: 'ready' });
            console.log(`[marketing-daily] ${runId} — composite image ready (scene=${sceneName})`);
          } else {
            await updateContent(campaignId, { image_status: 'failed' });
          }
        }
      } catch (imgErr) {
        // Non-fatal → preview falls back to the stock photo. Persist the error so
        // a failed image is self-diagnosing from the dashboard/DB.
        const imgMsg = imgErr instanceof Error ? imgErr.message : String(imgErr);
        console.warn(`[marketing-daily] ${runId} — composite failed (falls back to stock photo): ${imgMsg}`);
        await updateContent(campaignId, { image_status: 'failed' });
        await updateCampaign(campaignId, {
          error_message: [
            warnings.length ? `⚠️ ${warnings.join(' · ')}` : null,
            `🖼️ Imagen falló: ${imgMsg}`,
          ].filter(Boolean).join(' | ').slice(0, 2000),
        });
      }
    } else {
      await updateContent(campaignId, { image_status: 'skipped' });
    }

    // ── Step 6b: Non-primary language → skip video (one video/day) ─────────
    // The English variant ships as text-only so we don't pay for a second
    // HeyGen render. It goes straight to approval; the operator can attach a
    // video manually if a topic warrants it.
    if (!makeVideo) {
      await updateContent(campaignId, { video_status: 'skipped' });
      await updateCampaign(campaignId, { status: 'pending_approval' });
      const { sendMarketingPreview } = await import('@/lib/marketing/notify');
      if (!scheduled) await sendMarketingPreview(campaignId, null);
      return NextResponse.json({
        ok: true,
        run_id: runId,
        campaign_id: campaignId,
        language,
        status: 'pending_approval_no_video',
        theme: content.daily_theme,
        product: content.product_sku,
        duration_ms: Date.now() - startedAt,
      });
    }

    // ── Step 7: Submit HeyGen video job ────────────────────────────────────
    // Pull up to 3 product images so HeyGen can build a multi-scene Reel with
    // the product as the background, instead of the corporate avatar against
    // a flat blue wall (which looks like an obvious AI ad).
    const productImages = content.product_sku
      ? await getProductImages(content.product_sku, 3)
      : [];
    const useHiggsfield = VIDEO_PROVIDER === 'higgsfield' && !!process.env.HIGGSFIELD_API_KEY;
    console.log(`[marketing-daily] ${runId} — submitting ${useHiggsfield ? 'Higgsfield' : 'HeyGen'} video job (${productImages.length} bg images)`);
    try {
      let videoJob: { video_id: string };
      if (useHiggsfield) {
        // Image-to-video: animate the product still with a short, bright motion
        // prompt (Seedance over-flags dark scenes as NSFW — keep it clean).
        // Accuracy tactics (skill playbook): SLOW camera so labels stay legible,
        // concrete nouns, and a strong NEGATIVE baseline forbidding the exact
        // morphs the post-render verification gate catches (warped labels,
        // distorted geometry, duplicated/fabricated parts, morphed logo).
        const motionPrompt =
          `Subtle premium product commercial motion: a very slow, gentle dolly-in and a soft light sweep across the ` +
          `${content.product_sku ?? 'PECRON'} power station. The product stays perfectly sharp, accurate, undistorted and centered; ` +
          `its real labels, text, color, ports and logo remain identical to the input image and fully legible. ` +
          `Bright, clean, photorealistic studio look. ` +
          `Negative: no label warping, no changing or fabricated text, no distorted or melting geometry, ` +
          `no duplicated or extra parts, no morphing logo, no people, no overlay text, no fast moves, no camera shake.`;
        videoJob = await createHiggsfieldVideo(motionPrompt, campaignId, productImages);
      } else {
        videoJob = await createProductReviewVideo(content.youtube_script, campaignId, productImages);
      }
      await updateContent(campaignId, {
        heygen_video_id: videoJob.video_id, // column reused as the video job id regardless of provider
        video_status: 'processing',
      });
      console.log(`[marketing-daily] ${runId} — ${useHiggsfield ? 'Higgsfield' : 'HeyGen'} video_id: ${videoJob.video_id}`);
    } catch (videoErr) {
      // Video failure is non-fatal — we can still approve and post text content
      console.warn(`[marketing-daily] ${runId} — video provider failed: ${videoErr}`);
      await updateCampaign(campaignId, { status: 'pending_approval' });

      // Notify Eduardo even without video
      const { sendMarketingPreview } = await import('@/lib/marketing/notify');
      if (!scheduled) await sendMarketingPreview(campaignId, null);

      return NextResponse.json({
        ok: true,
        run_id: runId,
        campaign_id: campaignId,
        status: 'pending_approval_no_video',
        duration_ms: Date.now() - startedAt,
      });
    }

    // Campaign stays in 'creating_video' — HeyGen webhook will flip to 'pending_approval'
    console.log(`[marketing-daily] ${runId} — video submitted, waiting for HeyGen webhook`);

    return NextResponse.json({
      ok: true,
      run_id: runId,
      campaign_id: campaignId,
      status: 'creating_video',
      theme: content.daily_theme,
      product: content.product_sku,
      groups_discovered: facebookGroups.length,
      duration_ms: Date.now() - startedAt,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[marketing-daily] ${runId} FAILED:`, message);
    if (campaignId) await updateCampaign(campaignId, { status: 'failed', error_message: message });
    return NextResponse.json({ ok: false, error: message, run_id: runId }, { status: 500 });
  }
}
