-- STORE CLOSED switch (owner 2026-12-24). Reopen: set store_closed to 'false'.
create or replace function public.block_orders_when_closed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from public.site_settings where setting_key='store_closed' and is_active and lower(trim(setting_value))='true') then
    raise exception 'STORE_CLOSED' using errcode = 'P0001';
  end if;
  return new;
end $$;
revoke all on function public.block_orders_when_closed() from public, anon, authenticated;
drop trigger if exists a_block_orders_when_closed on public.orders;
create trigger a_block_orders_when_closed before insert on public.orders for each row execute function public.block_orders_when_closed();
insert into public.site_settings (setting_key, setting_value, setting_type, category, display_name, description)
select 'store_closed','false','text','general','Tienda cerrada','true = no new orders, Sol sells nothing, sales jobs stop (owner 2026-12-24)'
where not exists (select 1 from public.site_settings where setting_key='store_closed');
