-- Owner decisions 2026-12-18 (Ed):
--  1) Products already in Cuba (24–48 h delivery) are delivered only within 30 km (straight line) of La Salud,
--     Quivicán, Mayabeque, plus Centro Habana, Guanabacoa and La Habana del Este ("Include the 3 areas").
--     = all 15 municipalities of La Habana; Mayabeque: Batabanó, Bejucal, Melena del Sur, Quivicán, San José de las Lajas;
--       Artemisa: Alquízar, Bauta, Caimito, Guanajay, Güira de Melena, San Antonio de los Baños.
--  2) The delivery fee is $10 per panel (was $10 for every 3 panels); batteries/inverters stay $10 per unit.
--  3) Owner 2026-12-19: the rest of Mayabeque and Artemisa (11 municipalities) also get home delivery, in 3 to 5 days,
--     at $20 per delivery. Fee for panels: the first panel pays the full fee, each additional panel pays
--     cuba_in_cuba_extra_panel_fee ($5 near) / cuba_in_cuba_far_extra_panel_fee ($10 far). Other products: full fee per unit.
--     Near: 1/2/3/4/5 panels = $10/15/20/25/30. Far: $20/30/40/50/60. The panel price ($115) is not changed.
-- Rollback: delete the setting rows (the function falls back to cuba_in_cuba_provinces and to fee/2 per extra panel).

insert into site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select 'cuba_in_cuba_municipalities', 'La Habana|Arroyo Naranjo,La Habana|Boyeros,La Habana|Centro Habana,La Habana|Cerro,La Habana|Cotorro,La Habana|Diez de Octubre,La Habana|Guanabacoa,La Habana|La Habana del Este,La Habana|La Habana Vieja,La Habana|La Lisa,La Habana|Marianao,La Habana|Playa,La Habana|Plaza de la Revolución,La Habana|Regla,La Habana|San Miguel del Padrón,Mayabeque|Batabanó,Mayabeque|Bejucal,Mayabeque|Melena del Sur,Mayabeque|Quivicán,Mayabeque|San José de las Lajas,Artemisa|Alquízar,Artemisa|Bauta,Artemisa|Caimito,Artemisa|Guanajay,Artemisa|Güira de Melena,Artemisa|San Antonio de los Baños', 'text', 'cuba',
        'Tienda Cuba: municipios con entrega en 24-48 h',
        'Provincia|Municipio separados por coma. Radio de 30 km desde La Salud (Quivicán) + Centro Habana, Guanabacoa y La Habana del Este. Decisión del dueño 2026-12-18.', true
where not exists (select 1 from site_settings where setting_key = 'cuba_in_cuba_municipalities');

insert into site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select 'cuba_in_cuba_extra_panel_fee', '5', 'text', 'cuba', 'Tienda Cuba: entrega, cada panel adicional (zona cercana)', 'USD por cada panel después del primero en la misma entrega (zona de 24-48 h). El primer panel paga cuba_in_cuba_delivery_fee. Decisión del dueño 2026-12-19.', true
where not exists (select 1 from site_settings where setting_key = 'cuba_in_cuba_extra_panel_fee');

insert into site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select 'cuba_in_cuba_far_municipalities', 'Mayabeque|Güines,Mayabeque|Jaruco,Mayabeque|Madruga,Mayabeque|Nueva Paz,Mayabeque|San Nicolás,Mayabeque|Santa Cruz del Norte,Artemisa|Artemisa,Artemisa|Bahía Honda,Artemisa|Candelaria,Artemisa|Mariel,Artemisa|San Cristóbal', 'text', 'cuba', 'Tienda Cuba: municipios lejanos (entrega en 3 a 5 días)', 'Provincia|Municipio separados por coma. Resto de Mayabeque y Artemisa. Decisión del dueño 2026-12-19.', true
where not exists (select 1 from site_settings where setting_key = 'cuba_in_cuba_far_municipalities');

insert into site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select 'cuba_in_cuba_far_delivery_fee', '20', 'text', 'cuba', 'Tienda Cuba: entrega en municipios lejanos (primer panel o por unidad)', 'USD. Primer panel y cada producto que no es panel. Decisión del dueño 2026-12-19.', true
where not exists (select 1 from site_settings where setting_key = 'cuba_in_cuba_far_delivery_fee');

insert into site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select 'cuba_in_cuba_far_extra_panel_fee', '10', 'text', 'cuba', 'Tienda Cuba: entrega lejana, cada panel adicional', 'USD por cada panel después del primero en la misma entrega (municipios lejanos). Decisión del dueño 2026-12-19.', true
where not exists (select 1 from site_settings where setting_key = 'cuba_in_cuba_far_extra_panel_fee');

insert into site_settings (setting_key, setting_value, setting_type, category, display_name, description, is_active)
select 'cuba_in_cuba_far_delivery_time', '3 a 5 días', 'text', 'cuba', 'Tienda Cuba: plazo de entrega en municipios lejanos', 'Texto que Sol usa para el plazo. Decisión del dueño 2026-12-19.', true
where not exists (select 1 from site_settings where setting_key = 'cuba_in_cuba_far_delivery_time');

CREATE OR REPLACE FUNCTION public.create_cuba_order(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_enabled boolean; v_cert_ver text; v_basis text;
  v_items jsonb := '[]'::jsonb; v_item jsonb; v_prod products%rowtype; v_qty int; v_price numeric;
  v_subtotal numeric := 0; v_weight numeric := 0; v_n int := 0; v_in int := 0; v_pan int := 0; v_oth int := 0; v_fee numeric := 0; v_area text; v_far text; v_is_far boolean := false; v_extra numeric;
  v_zone cuba_zones%rowtype; v_s jsonb; v_r jsonb; v_type text; v_row orders%rowtype;
  v_email text; v_name text; v_phone text; v_carnet text; v_chk cuba_id_checks%rowtype; v_idnum text; v_scr text;
begin
  select setting_value = 'true' into v_enabled from site_settings where setting_key = 'cuba_checkout_enabled' and is_active limit 1;
  if not coalesce(v_enabled, false) and not public.is_admin() then raise exception 'CUBA_CHECKOUT_DISABLED'; end if;
  if lower(coalesce(p->>'payment_method','')) = 'zelle' and not coalesce((select setting_value = 'true' from site_settings where setting_key = 'cuba_zelle_enabled' and is_active limit 1), false) then raise exception 'ZELLE_DISABLED'; end if;  -- owner, 7 Dec 2026: "turn off zelle for. now"
  select setting_value into v_cert_ver from site_settings where setting_key = 'cuba_certification_version' limit 1;
  select setting_value into v_basis from site_settings where setting_key = 'cuba_license_basis' limit 1;

  if p is null or jsonb_typeof(p->'items') <> 'array' or jsonb_array_length(p->'items') = 0 then raise exception 'EMPTY_CART'; end if;
  v_s := coalesce(p->'sender', '{}'::jsonb); v_r := coalesce(p->'recipient', '{}'::jsonb);
  if coalesce(p->>'order_type','individual') <> 'individual' or coalesce(trim(v_r->>'businessName'),'') <> '' or coalesce(trim(v_r->>'businessId'),'') <> '' then raise exception 'INDIVIDUALS_ONLY'; end if;
  v_type := 'individual';

  v_email := lower(trim(coalesce(v_s->>'email',''))); v_name := trim(coalesce(v_s->>'fullName','')); v_phone := trim(coalesce(v_s->>'phone',''));
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'INVALID_EMAIL'; end if;
  if length(v_name) < 2 then raise exception 'INVALID_SENDER_NAME'; end if;
  if coalesce(v_s->>'address','') = '' or coalesce(v_s->>'city','') = '' or coalesce(v_s->>'state','') = '' or coalesce(v_s->>'zipCode','') = '' then raise exception 'INVALID_SENDER_ADDRESS'; end if;
  if coalesce(v_s->>'idType','') = '' or coalesce(v_s->>'idNumber','') = '' then raise exception 'SENDER_ID_REQUIRED'; end if;
  if (v_s->>'birthDate')::date > (current_date - interval '18 years') then raise exception 'SENDER_UNDER_18'; end if;
  if coalesce(v_s->>'idPhotoPath','') <> '' then
    select * into v_chk from cuba_id_checks where path = v_s->>'idPhotoPath' and used_at is null and created_at > now() - interval '2 hours' for update;
    if v_chk.path is null or not (v_chk.ok or v_chk.reason = 'service_error') then raise exception 'ID_PHOTO_NOT_VERIFIED'; end if;
  end if;
  v_idnum := v_s->>'idNumber';

  v_carnet := regexp_replace(coalesce(v_r->>'carnet',''), '\D', '', 'g');
  if coalesce(array_length(regexp_split_to_array(trim(coalesce(v_r->>'fullName','')), '\s+'), 1), 0) < 3 then raise exception 'INVALID_RECIPIENT_NAME'; end if;  -- owner, 7 Dec 2026: name and two last names, as on the carnet
  if length(v_carnet) <> 11 then raise exception 'INVALID_CARNET'; end if;
  if coalesce(v_r->>'phone','') = '' or coalesce(v_r->>'street','') = '' then raise exception 'INVALID_RECIPIENT_ADDRESS'; end if;

  select * into v_zone from cuba_zones where id::text = p->>'zone_id' and (is_active or public.is_admin());
  if v_zone.id is null then raise exception 'ZONE_NOT_AVAILABLE'; end if;

  if coalesce((p->'certification'->>'accepted')::boolean, false) is not true then raise exception 'CERTIFICATION_REQUIRED'; end if;

  for v_item in select * from jsonb_array_elements(p->'items') loop
    v_n := v_n + 1; if v_n > 20 then raise exception 'TOO_MANY_ITEMS'; end if;
    v_qty := greatest(1, least(20, coalesce((v_item->>'quantity')::int, 1)));
    select * into v_prod from products where sku = v_item->>'sku' and is_active = true and cuba_enabled = true and cuba_ear99_confirmed = true limit 1;
    if v_prod.id is null then raise exception 'PRODUCT_NOT_AVAILABLE_FOR_CUBA: %', v_item->>'sku'; end if;
    v_price := coalesce(v_prod.cuba_price, v_prod.price);
    if coalesce(v_prod.availability_status,'in_stock') = 'out_of_stock' or coalesce(v_price,0) <= 0 then raise exception 'PRODUCT_UNAVAILABLE: %', v_prod.sku; end if;
    v_subtotal := v_subtotal + v_price * v_qty; v_weight := v_weight + coalesce(v_prod.weight_lbs,0) * v_qty; if v_prod.available_in_cuba then v_in := v_in + 1; if v_prod.category = 'panel' then v_pan := v_pan + v_qty; else v_oth := v_oth + v_qty; end if; end if;
    v_items := v_items || jsonb_build_object('id', v_prod.id, 'sku', v_prod.sku, 'mpn', v_prod.mpn, 'slug', coalesce(v_prod.url_slug, v_prod.slug),
      'name', coalesce(v_prod.name_public, v_prod.name), 'name_en', v_prod.name_en, 'brand', v_prod.brand, 'category', v_prod.category,
      'price', v_price, 'quantity', v_qty, 'weight_lbs', v_prod.weight_lbs, 'image_url', coalesce(v_prod.primary_image_url, v_prod.image_url), 'source', 'database', 'addedAt', now());
  end loop;
  v_subtotal := round(v_subtotal, 2);
  -- Owner rule, 4 Dec 2026: a product that is already in Cuba pays a flat fee per delivery (site_settings cuba_in_cuba_delivery_fee, default 10). One order = one delivery route.
  if v_in > 0 and v_in < v_n then raise exception 'MIXED_DELIVERY'; end if;
  -- Owner rule, 18 Dec 2026: products already in Cuba are delivered only in the municipalities listed in site_settings
  -- cuba_in_cuba_municipalities ("Provincia|Municipio", comma-separated): a 30 km radius from La Salud (Quivicán) plus
  -- Centro Habana, Guanabacoa and La Habana del Este. Without that setting the province list (7 Dec 2026 rule) applies.
  if v_in > 0 then
    v_area := (select nullif(trim(setting_value), '') from site_settings where setting_key = 'cuba_in_cuba_municipalities' and is_active limit 1);
    if v_area is not null then
      if not ((v_zone.province || '|' || v_zone.municipality) = any (string_to_array(v_area, ','))) then
        -- owner, 19 Dec 2026: farther municipalities (3-5 days, higher fee) in cuba_in_cuba_far_municipalities
        v_far := (select nullif(trim(setting_value), '') from site_settings where setting_key = 'cuba_in_cuba_far_municipalities' and is_active limit 1);
        if v_far is not null and (v_zone.province || '|' || v_zone.municipality) = any (string_to_array(v_far, ',')) then v_is_far := true;
        else raise exception 'IN_CUBA_AREA_ONLY'; end if;
      end if;
    elsif not (v_zone.province = any (string_to_array(coalesce((select nullif(trim(setting_value), '') from site_settings where setting_key = 'cuba_in_cuba_provinces' and is_active limit 1), 'La Habana,Mayabeque'), ','))) then
      raise exception 'IN_CUBA_AREA_ONLY';
    end if;
  end if;
  if v_in > 0 then
    -- owner, 19 Dec 2026: first panel pays the full fee, each additional panel pays the extra-panel fee; other products pay the full fee per unit.
    if v_is_far then
      select nullif(trim(setting_value), '')::numeric into v_fee from site_settings where setting_key = 'cuba_in_cuba_far_delivery_fee' and is_active limit 1;
      v_fee := coalesce(v_fee, 20);
      select nullif(trim(setting_value), '')::numeric into v_extra from site_settings where setting_key = 'cuba_in_cuba_far_extra_panel_fee' and is_active limit 1;
    else
      select nullif(trim(setting_value), '')::numeric into v_fee from site_settings where setting_key = 'cuba_in_cuba_delivery_fee' and is_active limit 1;
      v_fee := coalesce(v_fee, 10);
      select nullif(trim(setting_value), '')::numeric into v_extra from site_settings where setting_key = 'cuba_in_cuba_extra_panel_fee' and is_active limit 1;
    end if;
    v_extra := coalesce(v_extra, v_fee / 2);
    v_fee := (case when v_pan > 0 then v_fee + v_extra * (v_pan - 1) else 0 end) + v_fee * v_oth;
  else v_fee := coalesce(v_zone.delivery_fee, 0); end if;

  insert into orders (user_id, customer_email, customer_name, customer_phone, customer_identity_card_number,
    shipping_address, sender_address, sender_info, recipient_info, sender_name, sender_email, sender_phone, sender_country,
    items, subtotal, shipping_cost, agency_fee, tax, discount, total, total_weight,
    payment_method, status, payment_status, is_ship_to_cuba, shipping_toggle, delivery_country_code, order_type, license_exception,
    declaration_accepted, declaration_meta, export_compliance_checked, screening_result,
    compliance_retention_required, retention_until, retention_reason, notes, order_data)
  values (auth.uid(), v_email, trim(v_r->>'fullName'), v_r->>'phone', v_carnet,
    jsonb_build_object('fullName', trim(v_r->>'fullName'), 'street', v_r->>'street', 'reparto', coalesce(v_r->>'reparto',''), 'apartmentSuite', coalesce(v_r->>'apartmentSuite',''),
      'province', v_zone.province, 'municipality', v_zone.municipality, 'country', 'CU', 'phone', v_r->>'phone', 'notes', coalesce(v_r->>'notes','')),
    jsonb_build_object('fullName', v_name, 'address', v_s->>'address', 'address2', coalesce(v_s->>'address2',''), 'city', v_s->>'city', 'state', upper(v_s->>'state'), 'zipCode', v_s->>'zipCode', 'country', 'US', 'phone', v_phone),
    jsonb_build_object('fullName', v_name, 'email', v_email, 'phone', v_phone, 'idType', v_s->>'idType',
      'idNumberMasked', repeat('•', greatest(length(v_idnum) - 4, 0)) || right(v_idnum, 4), 'idAutoRead', coalesce(v_chk.ok, false), 'idReviewRequired', coalesce(not v_chk.ok, false), 'idPhotoProvided', v_chk.path is not null),
    jsonb_build_object('fullName', trim(v_r->>'fullName'), 'carnet', v_carnet, 'phone', v_r->>'phone', 'email', coalesce(v_r->>'email',''), 'relationship', coalesce(v_r->>'relationship',''),
      'recipientType', v_type, 'businessName', '', 'businessId', '', 'endUse', coalesce(v_r->>'endUse','')),
    v_name, v_email, v_phone, 'US',
    v_items, v_subtotal, v_fee, 0, 0, 0, v_subtotal + v_fee, v_weight,
    case when lower(coalesce(p->>'payment_method', '')) = 'zelle' then 'zelle' else 'tropipay' end, 'pending_payment', 'pending', true, 'cuba', 'CU', 'SCP', coalesce(v_basis, 'SCP'),
    true, jsonb_build_object('version', coalesce(v_cert_ver,'DRAFT-0'), 'accepted_at', now(), 'text_sha256', p->'certification'->>'textSha256', 'lang', coalesce(p->>'lang','es'),
      'statements', coalesce(p->'certification'->'statements', '[]'::jsonb), 'user_agent', left(coalesce(p->'certification'->>'userAgent',''), 300)),
    false, 'pending',
    true, (current_date + interval '10 years')::date, 'Cuba export order: 15 CFR 762.6 / 31 CFR 501.601',
    nullif(trim(coalesce(v_r->>'notes','')),''),
    jsonb_build_object('source', 'web-cuba-min-v1', 'lang', coalesce(p->>'lang','es'), 'zone_id', v_zone.id, 'days_min', case when v_in > 0 then null else v_zone.days_min end, 'days_max', case when v_in > 0 then null else v_zone.days_max end, 'delivery_hours_min', case when v_in > 0 then (case when v_is_far then 72 else 24 end) end, 'delivery_hours_max', case when v_in > 0 then (case when v_is_far then 120 else 48 end) end, 'recipient_type', v_type, 'in_cuba', v_in > 0))
  returning * into v_row;

  insert into cuba_order_private (order_id, sender_id_type, sender_id_number, sender_id_issuer, sender_id_expiry, sender_birth_date, sender_id_photo_path, id_auto_read)
  values (v_row.id, v_s->>'idType', v_idnum, coalesce(v_s->>'idIssuer',''), coalesce(v_s->>'idExpiry',''), v_s->>'birthDate', nullif(v_s->>'idPhotoPath',''), coalesce(v_chk.ok, false));
  update cuba_id_checks set used_at = now() where path = v_chk.path;
  v_scr := cuba_screen_order(v_row.id);

  return jsonb_build_object('id', v_row.id, 'order_number', v_row.order_number, 'subtotal', v_row.subtotal, 'shipping_cost', v_row.shipping_cost, 'total', v_row.total,
    'days_min', case when v_in > 0 then null else v_zone.days_min end, 'days_max', case when v_in > 0 then null else v_zone.days_max end, 'delivery_hours_min', case when v_in > 0 then (case when v_is_far then 72 else 24 end) end, 'delivery_hours_max', case when v_in > 0 then (case when v_is_far then 120 else 48 end) end, 'payment_method', v_row.payment_method, 'screening', v_scr);
end; $function$;
