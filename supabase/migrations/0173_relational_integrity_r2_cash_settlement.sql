-- Prepared only: human production preflight and explicit approval required.
-- R2: cash settlements reference parents of the same merchant. The scope is the
-- merchant, never the shop: cash_settlement, settlement_allocation and
-- settlement_shortfall carry no shop_id, a driver serves several shops through
-- driver_shop, and one remittance may cover orders of several shops.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Fixed ordering covers both parent and child changes during the preflight.
lock table public.cash_settlement, public.driver, public.orders,
  public.settlement_allocation, public.settlement_shortfall
  in share row exclusive mode;

do $$
declare
  invalid_count bigint;
begin
  select sum(n) into invalid_count from (
    select count(*) n from public.cash_settlement c join public.driver p on p.id = c.driver_id
      where c.merchant_account_id is distinct from p.merchant_account_id
    union all
    select count(*) from public.settlement_allocation c join public.orders p on p.id = c.order_id
      where c.merchant_account_id is distinct from p.merchant_account_id
    union all
    select count(*) from public.settlement_allocation c join public.cash_settlement p on p.id = c.settlement_id
      where c.merchant_account_id is distinct from p.merchant_account_id
    union all
    select count(*) from public.settlement_shortfall c join public.driver p on p.id = c.driver_id
      where c.merchant_account_id is distinct from p.merchant_account_id
    union all
    select count(*) from public.settlement_shortfall c join public.cash_settlement p on p.id = c.settlement_id
      where c.merchant_account_id is distinct from p.merchant_account_id
  ) inconsistencies;
  if invalid_count > 0 then
    raise exception 'relational integrity preflight: % inconsistent references; human review required', invalid_count
      using errcode = '23514';
  end if;
end;
$$;

-- PostgreSQL requires exact unique keys for composite FK targets. Driver already
-- has driver_tenant_id_key (merchant_account_id, id). orders_tenant_shop_id_key
-- (merchant_account_id, shop_id, id) does not match (merchant_account_id, id).
alter table public.orders add constraint orders_tenant_id_key unique (merchant_account_id, id);
alter table public.cash_settlement add constraint cash_settlement_tenant_id_key unique (merchant_account_id, id);

alter table public.cash_settlement drop constraint cash_settlement_driver_id_fkey;
alter table public.cash_settlement add constraint cash_settlement_driver_id_fkey
  foreign key (merchant_account_id, driver_id)
  references public.driver (merchant_account_id, id);

alter table public.settlement_allocation drop constraint settlement_allocation_order_id_fkey;
alter table public.settlement_allocation add constraint settlement_allocation_order_id_fkey
  foreign key (merchant_account_id, order_id)
  references public.orders (merchant_account_id, id);
alter table public.settlement_allocation drop constraint settlement_allocation_settlement_id_fkey;
alter table public.settlement_allocation add constraint settlement_allocation_settlement_id_fkey
  foreign key (merchant_account_id, settlement_id)
  references public.cash_settlement (merchant_account_id, id) on delete cascade;

alter table public.settlement_shortfall drop constraint settlement_shortfall_driver_id_fkey;
alter table public.settlement_shortfall add constraint settlement_shortfall_driver_id_fkey
  foreign key (merchant_account_id, driver_id)
  references public.driver (merchant_account_id, id);
alter table public.settlement_shortfall drop constraint settlement_shortfall_settlement_id_fkey;
alter table public.settlement_shortfall add constraint settlement_shortfall_settlement_id_fkey
  foreign key (merchant_account_id, settlement_id)
  references public.cash_settlement (merchant_account_id, id) on delete cascade;

commit;
