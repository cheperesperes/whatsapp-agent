-- Owner 2026-12-19: "Focus on Cuba first. The ad is Cuba related; if the
-- customer writes in Spanish it is for Cuba." A WhatsApp chat that starts from
-- ANY Meta ad and is written in Spanish is a Tienda Cuba chat (Sol).
-- Set setting_value to 'false' while a U.S. WhatsApp ad runs (no deploy needed).
insert into public.site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select
  'cuba_ad_spanish_default',
  'true',
  'text',
  'cuba',
  'Cuba: Spanish ad chats are Cuba chats',
  'true = a WhatsApp chat that starts from any Meta ad and is written in Spanish is treated as a Tienda Cuba chat. Set false while a U.S. WhatsApp ad runs.',
  true
where not exists (select 1 from public.site_settings where setting_key = 'cuba_ad_spanish_default');
