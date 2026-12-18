-- Owner 2026-12-18: Sol recognizes a Tienda Cuba ad by its Meta ad ID, so the
-- chat starts in Cuba mode even when Meta's "text improvements" reword the ad.
-- Value: Meta ad IDs, comma-separated. First one: the Christmas Waaree ad
-- "Waaree 590 W Navidad Cuba - 115 - WhatsApp Sol" (120253899342030130).
-- To add a future Cuba ad, append its ID to setting_value; no deploy needed.
insert into public.site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select
  'cuba_ad_ids',
  '120253899342030130',
  'text',
  'cuba',
  'Cuba: Meta ad IDs (WhatsApp)',
  'Meta ad IDs, comma-separated. A WhatsApp chat that starts from one of these ads is treated as a Tienda Cuba chat (Sol), whatever the ad text says.',
  true
where not exists (select 1 from public.site_settings where setting_key = 'cuba_ad_ids');
