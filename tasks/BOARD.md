# Task board — Oiikon Sol WhatsApp Agent

Single source of truth for **what to do next**. Move cards between sections as work
progresses: `Backlog → In progress → Done`. Keep the newest *Done* items at the top.

For ready-to-paste, fully-specified task prompts (the big multi-phase ones), see
[`../CLAUDE_CODE_PROMPTS.md`](../CLAUDE_CODE_PROMPTS.md). This board is the lightweight
day-to-day tracker that points at those when needed.

**Card format:** `- [ ] <short title> — <one-line context> (owner, optional #issue/PR)`

---

## 🟡 Backlog (next up)

<!-- Add new tasks here. Most important at the top. -->
- [ ] GCLID/FBCLID attribution system — Meta CAPI + Google Ads offline conversions. Full spec in CLAUDE_CODE_PROMPTS.md → TASK 2. Prereq: 10+ "venta ganada" marked first.
- [ ] Live Google Ads API spend sync — needs developer token + OAuth. Until then, spend is logged manually in the Negocio board (ad_spend table).

## 🔵 In progress

<!-- Move a card here when you start it. Try to keep this short. -->
- [x] Set up daily task organization — board + daily log + summary script (this change).

## 🟢 Done

<!-- Move finished cards here, newest first. Date them. -->
- 2026-12-11 — Website (oiikon.com, outside this repo): Cuba store search step 1 live on its 7 pages (/cuba, Waaree panel, PECRON F1000LFP, E1000LFP, E1500LFP, E2400LFP, E3600LFP): new search descriptions that name "La Tienda Cuba de Oiikon (oiikon.com)", the price, delivery area and time; a link to llms.txt for AI assistants; structured data (product list on /cuba, breadcrumb on each product page). Published through the hPanel File Manager editor; all 7 pages checked byte for byte after publishing; admin pages, robots.txt, the Cuba sitemap and llms.txt unchanged. Next (needs the owner's OK): rebuild the Cuba section of llms.txt from the database, IndexNow, question pages.
- 2026-12-10 — Lock check after the 10:15 UTC brand stock run: the 7 locked SKUs were reported as "stock distinto" and not applied; store and Sol both still sold out; 0 orders. Website: Cuba store sitemap (sitemap-cuba.xml) sent to Google Search Console (Success, 7 pages) and Bing (Processing), indexing requested for the 7 Cuba pages on both.
- 2026-12-09 — Sol catalog matched to the store: /api/cron/sync-inventory had stopped writing since 2026-11-07 because the owner's sold-out and pre-order changes flipped 26 of 54 rows (48%), above its 30% guard (INVENTORY_SYNC_MAX_FLIP_PCT). With the owner's OK the same 26 values were written by hand to agent_product_catalog (in_stock false, stock_quantity 0; inventory_sync_log source `owner-approved-2026-12-09`); the sync now finds 0 changes and runs normally. Sol stops offering pay links for sold-out and pre-order items.
- 2026-12-09 — Brand stock sync keeps the owner's U.S. sold-out decision: the 10:15 UTC run set 7 products back to in stock (L03YTJUSKBJ5000W-1, SG48100M, SG48200T, SPH302480A, SPH5048P, SPH6548P, SPH8048P) because the ECO-WORTHY and SunGold sites list them as available, undoing the owner's 2026-12-08 "agotado". They were set back to out_of_stock in the database (admin_change_log `availability_2026-12-09_owner_agotado_us_restore`) and are now in OWNER_LOCKED_SKUS in /api/cron/pecron-map-audit, which is always locked even when the STOCK_LOCKED_SKUS environment variable is set. Still reported in the digest as "stock distinto".
- 2026-11-21 — Post links fixed and tagged: posts were written with oiikon.com/product/<sku>, a page that does not exist (product pages use the slug), so they went to the 404 page. Posts now get the real product page (English posts the /en page), and at publish time every oiikon.com link gets campaign tags (utm_source facebook/instagram, utm_campaign sol-<date>-<lang>, utm_content SKU) so visits and orders can be traced to the post. Also repairs links in posts already written.
- 2026-11-21 — Weekly marketing plan: Sol prepares the week on Sunday (3 Spanish posts for Mon/Wed/Fri + 1 English for Thu, images, product rotated by the post's date), the owner approves them in one sitting at /dashboard/marketing/semana ("Aprobar todas"), and /api/cron/marketing-publish publishes each approved post on its date at 10 AM ET — skipping (and expiring) any post whose product sold out. Replaces the daily generate-and-reply-SI flow; a WhatsApp "SI" can no longer publish a future-dated post. Sunday WhatsApp tells the owner the week is ready.
- 2026-11-20 — Marketing queue reliability: campaign statuses `partial` (some platforms published) and `expired` (never approved, stale) now exist in the database and dashboard — `partial` was being refused by the status check, which left 11 Facebook-published campaigns stuck in "Publicando...". Before each daily generation Sol expires approvals older than 7 days and settles any campaign stuck in publishing. Queue cleaned: 180 stale approvals expired, 11 stuck set to partial.
- 2026-11-18 — Owner command `/order` (latest paid order) and `/order ORD-…`: Sol replies with the supplier-ready text. Added because the pushed message from the cron was accepted by WhatsApp but did not arrive; delivery reports are now recorded on order_supplier_notices.
- 2026-11-18 — Supplier order message: /api/cron/supplier-order-message (every 10 min) sends the operator one WhatsApp per new paid store order with the supplier-ready text (order #, model/SKU, quantity, ship-to name, address, phone; never the customer's email or the price). The owner forwards it to the supplier. One message per order (table order_supplier_notices; older paid orders pre-seeded so nothing old is sent). `?dry=1` previews.
- 2026-11-17 — Brand stock sync: TROLLEY added to the STOCK_LOCKED_SKUS default (owner set it sold out; PECRON's E3000TROLLEY feed shows it available and would flip it back). Kits (BUNDLE-*, *X2) were already skipped. Also alias F5000LFP → F5000LFP-1 (PECRON's bare-unit SKU) so its price is checked against MAP.
- 2026-11-16 — Brand stock sync respects owner decisions: /api/cron/pecron-map-audit no longer changes a product set to pre_order (E3800LFP ships late December though PECRON lists it as sellable) or a SKU in STOCK_LOCKED_SKUS (default E3600LFP: in stock with us, sold out on PECRON.com). Both still show in the digest as "stock distinto". Owner: the store database is the source of truth for stock.
- 2026-11-06 — Brand price sync, daily: /api/cron/pecron-map-audit now reads the PECRON, ECO-WORTHY and SunGold Power Shopify feeds every day (10:15 UTC), matches SKUs strictly (exact, GW- prefix, SKU token, model in our name), and auto-applies the brand price on exact matches (MAP_AUTO_APPLY=raise by default: only raises to MAP; all = also lowers; off = report only; max 15 changes per run) to products.price + agent_product_catalog.sell_price. WhatsApp digest lists the changes + remaining findings.
- 2026-10-27 — Funnel closed automatically + morning digest: /api/cron/order-conversions links every paid order to the WhatsApp conversation with the same phone (converted_at = paid_at, [CONVERSION:…] sentinel, idempotent) every 6h; /api/cron/hot-leads-digest sends the operator one WhatsApp at 12:30 UTC with the hot/warm leads scored in the last 48h (name · phone · product · last message · recommended action) plus unresolved handoffs.
- 2026-10-27 — Model upgrade: Sol replies on claude-sonnet-5-5, helpers (classifier/extraction/lead scoring/competitors) on claude-haiku-5-5, nightly review on the Sol model. All IDs now live in lib/models.ts and can be overridden on Vercel (SOL_MODEL, SOL_HELPER_MODEL, SOL_REVIEW_MODEL) — rollback without a deploy.
- 2026-10-27 — Web chat handoff + order status: a web handoff now escalates the conversation, alerts the operator on WhatsApp and shows the visitor a "Continuar por WhatsApp" button (before: Sol said "le conecto" and nothing happened). Sol answers "¿dónde está mi pedido?" herself on both channels when the customer gives an order number and it's verified (sender phone on WhatsApp / order email on web). Widget renders **bold** correctly.
- 2026-07-09 — Bundle→base stock rule: kits showing available while their power station was out (Kit Hogar 2400 → E2400LFP, Kit Hogar 5000 → F5000LFP) fixed in both the store and Sol's catalog, and the 10-min sync cron now enforces it automatically — a kit flips out of stock (inheriting the base's status) the moment its station does, on both sides. Base derived from the kit's name so new kits are covered; expansion batteries deliberately exempt.
- 2026-07-04 — Cron cleanup: removed two zero-output crons (competitor-stats, comment-responder — 0 rows produced ever) and consolidated the four hourly follow-up crons into one /api/cron/followups dispatcher (same jobs, same order, per-job 50s timeout). 17 app crons → 12. Cloud routines consolidated to 2 (daily summary + corrected coach/strategist v2).
- 2026-07-02 — KB training pass: triaged the 2,324-row kb_suggestions queue (rejected 489: exact duplicates, pricing-category as policy, and clusters now covered), and added 7 canonical catalog-verified knowledge_base entries for the top repeated customer questions (payment methods, shipping regions, delivery time, E-series/F-series model comparisons). Live immediately — KB loads per message.
- 2026-07-02 — Ad-spend truth: imported June's real spend from Ads Manager CSVs into ad_spend ($604.95 = Meta $426.42 + Google $178.53; ROAS card live), and fetchAdSpend now throws on Meta API failure instead of silently reporting $0 (root cause of the fake $0 auto-sync row).
- 2026-07-02 — Judge ground truth + funnel close-link fix: sol-learning judge now grades prices/coupons against the live catalog (Pecron-mirror discounts no longer flagged as "invented"), a poisoned "never share prices" auto-learning was retired and its class is now regex-blocked, and the funnel dashboard detects the post-#290 storefront close links (7d pay-links: 1 → 5).
- 2026-07-01 — Negocio board: connected the empty feeds — live Facebook engagement + weekly FB spend auto-sync (social-stats cron) and a manual ad-spend logger (Google/WhatsApp) that activates ROAS.
- 2026-07-01 — Business dashboard ("Negocio"): unified revenue/profit, ad spend (FB/Google/WhatsApp), web traffic, Sol agent, social engagement + daily automations, probability-of-success score, auto-suggestions, and a daily snapshot cron.
- 2026-06-29 — Rebuilt 3-tier menu around in-stock heroes + generalized sizing example (#299)
- 2026-06-29 — Value-led diaspora answer; auto-return to Sol after operator text (#297, #298)
- 2026-06-28 — Close link now routes to storefront Stripe checkout; retired PayPal pay-links (#290)
- 2026-06-27 — Lean prompt rewrite (1660 → 333 lines); price-objection ladder financing-first (#278, #279)
- 2026-06-27 — Fixed inventory sync cron (UPDATE not upsert) + liveness heartbeat (#274, #275)
