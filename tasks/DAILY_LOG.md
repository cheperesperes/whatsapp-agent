# Daily work log — Oiikon Sol WhatsApp Agent

A dated journal of what got done each day. New entries go at the **top**.
Generate entries automatically from git with:

```bash
npm run task:summary -- --write
```

You can still hand-edit any entry to add notes the commits don't capture.

<!-- DAILY-LOG:ENTRIES -->

## 2026-12-14

_4 commits · cheperesperes, Claude_

- feat(sol): lead capture, back-in-stock waitlist, pre-order ETAs, clickable chat links (#375)
- feat(sol): lead-capture tag, back-in-stock waitlist, pre-order ETAs, clickable web-chat links
- fix(sol): channel-aware WhatsApp answer on web chat; remove word bans (#374)
- fix(sol): channel-aware WhatsApp answer on web chat; remove word bans

## 2026-12-11

_No commits · hand entry_

- Website (oiikon.com, not this repo): Cuba store search step 1 live on 7 pages — new search descriptions, llms.txt link, structured data. Checked byte for byte after publishing.
- Website: Cuba store steps 2–4 live — 8 question pages, llms.txt Cuba section from the database, sitemap with 15 pages, footer link; IndexNow sent (202 Accepted).
- Open for the owner: Sol is USA-only and refuses Cuba topics, but the Cuba store pages send WhatsApp questions to Sol's number.
- Owner decided: Sol answers Tienda Cuba questions on the website chat only, for buyers outside Cuba; WhatsApp stays USA-only.
- Sol v1 PR opened (not merged): helper model thinking setting fixed per model; Apple Pay / Google Pay answer; Tienda Cuba facts from the database on the website chat with link, WhatsApp and hand-off guards; nightly price check knows Cuba prices. Smoke test scripts/smoke-cuba-web.ts 34/34.
- Sol v1 merged (#368) and live on production; compliance rules added after the owner's "Make sure sol reply and compliance"; preview test 11 messages / 9 chats + 1 production check, all correct.
- #370 merged and the 15 Cuba pages published: their WhatsApp buttons now open Sol's website chat (Tienda Cuba mode). Verified live.
- Cuba pages: footer WhatsApp number removed and one missed WhatsApp line changed to the chat. Verified live.

## 2026-12-10

_No commits · hand entry_

- Checked the 10:15 UTC brand stock run: the 7 locked SKUs stayed sold out (reported, not applied); 0 orders.
- Website: Cuba store sitemap sent to Google Search Console and Bing; indexing requested for the 7 Cuba pages.

## 2026-12-09

_1 commit · Claude_

- fix(sync): keep owner's U.S. sold-out decision for 7 ECO-WORTHY/SunGold SKUs
- Database, no commit: Sol catalog (agent_product_catalog) matched to the store, 26 rows; the inventory sync had stopped on its 30% guard since 2026-11-07.

## 2026-06-29

- feat(sol): rebuild 3-tier menu around in-stock heroes + generalize sizing example (#299)
- feat(sol): value-led diaspora answer — lead with the family solution (#298)
- feat(sol): auto-return to Sol after operator text + right-size education (#297)
- feat(sol): speak plain language + AI-disclosure rule (#296)
- feat(sol): proactive value-comparison + 5 contradiction fixes + live pre-order (#295)
- feat(sol): fire diaspora forwarding-help consistently + offer Affirm on every price reveal (#293)
- feat(sol): present PRE-ORDER items as orderable in chat (#292)

## 2026-06-28

- feat(sol): close link = storefront Stripe checkout, retire PayPal pay-links (#290)
- fix(sol): Affirm routes to the product-page link, never the PayPal pay-link (#289)
- feat(sol): value clarity — lead with HOURS, all-in final cost (#287)
- fix(sol): E3600 = 3,072Wh + energy-independence framing (#286)
- feat(sol): diaspora — HELP with the onward-shipping path (#285)
- fix(sol): deterministic product-link corrector — stop the F3000 ad 404s (#284)
