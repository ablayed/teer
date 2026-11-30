-- Prepared only: human production preflight and explicit approval required.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Fixed ordering covers both parent and child changes during the preflight.
lock table public.call_log, public.customer, public.delivery_address,
  public.order_line, public.order_state_transition, public.orders, public.product
  in share row exclusive mode;

do $$
declare
  invalid_count bigint;
begin
  select sum(n) into invalid_count from (
    select count(*) n from public.call_log c join public.orders p on p.id = c.order_id
      where (c.merchant_account_id, c.shop_id) is distinct from (p.merchant_account_id, p.shop_id)
    union all
    select count(*) from public.delivery_address c join public.customer p on p.id = c.customer_id
      where (c.merchant_account_id, c.shop_id) is distinct from (p.merchant_account_id, p.shop_id)
    union all
    select count(*) from public.delivery_address c join public.orders p on p.id = c.order_id
      where (c.merchant_account_id, c.shop_id) is distinct from (p.merchant_account_id, p.shop_id)
    union all
    select count(*) from public.order_line c join public.orders p on p.id = c.order_id
      where (c.merchant_account_id, c.shop_id) is distinct from (p.merchant_account_id, p.shop_id)
    union all
    select count(*) from public.order_line c join public.product p on p.id = c.product_id
      where c.merchant_account_id is distinct from p.merchant_account_id
    union all
    select count(*) from public.order_state_transition c join public.orders p on p.id = c.order_id
      where (c.merchant_account_id, c.shop_id) is distinct from (p.merchant_account_id, p.shop_id)
    union all
    select count(*) from public.orders c join public.customer p on p.id = c.customer_id
      where c.merchant_account_id is distinct from p.merchant_account_id
  ) inconsistencies;
  if invalid_count > 0 then
    raise exception 'relational integrity preflight: % inconsistent references; human review required', invalid_count
      using errcode = '23514';
  end if;
end;
$$;

-- PostgreSQL requires exact unique keys for composite FK targets. Customer
-- already has customer_tenant_shop_id_key; existing child FK indexes are reused.
alter table public.orders add constraint orders_tenant_shop_id_key unique (merchant_account_id, shop_id, id);
alter table public.customer add constraint customer_tenant_id_key unique (merchant_account_id, id);
-- Manual carts currently allow a product from another shop of the same merchant;
-- Shopify import may enforce a stricter shop check in its own write path.
alter table public.product add constraint product_tenant_id_key unique (merchant_account_id, id);

alter table public.call_log drop constraint call_log_order_id_fkey;
alter table public.call_log add constraint call_log_order_id_fkey
  foreign key (merchant_account_id, shop_id, order_id)
  references public.orders (merchant_account_id, shop_id, id) on delete cascade;

alter table public.delivery_address drop constraint delivery_address_customer_id_fkey;
alter table public.delivery_address add constraint delivery_address_customer_id_fkey
  foreign key (merchant_account_id, shop_id, customer_id)
  references public.customer (merchant_account_id, shop_id, id) on delete cascade;
alter table public.delivery_address drop constraint delivery_address_order_id_fkey;
alter table public.delivery_address add constraint delivery_address_order_id_fkey
  foreign key (merchant_account_id, shop_id, order_id)
  references public.orders (merchant_account_id, shop_id, id) on delete cascade;

alter table public.order_line drop constraint order_line_order_id_fkey;
alter table public.order_line add constraint order_line_order_id_fkey
  foreign key (merchant_account_id, shop_id, order_id)
  references public.orders (merchant_account_id, shop_id, id) on delete cascade;
alter table public.order_line drop constraint order_line_product_id_fkey;
alter table public.order_line add constraint order_line_product_id_fkey
  foreign key (merchant_account_id, product_id)
  references public.product (merchant_account_id, id) on delete set null (product_id);

alter table public.order_state_transition drop constraint order_state_transition_order_id_fkey;
alter table public.order_state_transition add constraint order_state_transition_order_id_fkey
  foreign key (merchant_account_id, shop_id, order_id)
  references public.orders (merchant_account_id, shop_id, id) on delete cascade;

alter table public.orders drop constraint orders_customer_id_fkey;
alter table public.orders add constraint orders_customer_id_fkey
  foreign key (merchant_account_id, customer_id)
  references public.customer (merchant_account_id, id) on delete set null (customer_id);

-- A number of existing callers intentionally omit child shop_id. Derive it from
-- the authoritative parent before the older default-store trigger can run.
create function public.derive_order_child_shop()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.shop_id is null then
    if tg_table_name = 'delivery_address' and new.order_id is null then
      select c.shop_id into new.shop_id from public.customer c
        where c.id = new.customer_id and c.merchant_account_id = new.merchant_account_id;
    else
      select o.shop_id into new.shop_id from public.orders o
        where o.id = new.order_id and o.merchant_account_id = new.merchant_account_id;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.derive_order_child_shop() from public, anon, authenticated;
create trigger a_order_parent_shop before insert on public.call_log
  for each row execute function public.derive_order_child_shop();
create trigger a_order_parent_shop before insert on public.delivery_address
  for each row execute function public.derive_order_child_shop();
create trigger a_order_parent_shop before insert on public.order_line
  for each row execute function public.derive_order_child_shop();
create trigger a_order_parent_shop before insert on public.order_state_transition
  for each row execute function public.derive_order_child_shop();

-- Preserve existing PostgREST embeds that use the legacy column name as a
-- relationship hint. Composite foreign keys no longer expose that hint.
-- SECURITY INVOKER retains the caller's RLS visibility on the returned rows.
create function public.customer_id(p_order public.orders)
returns setof public.customer rows 1
language sql stable security invoker set search_path = ''
as $$ select c.* from public.customer c where c.id = p_order.customer_id $$;
revoke all on function public.customer_id(public.orders) from public, anon;
grant execute on function public.customer_id(public.orders) to authenticated, service_role;

create function public.order_id(p_transition public.order_state_transition)
returns setof public.orders rows 1
language sql stable security invoker set search_path = ''
as $$ select o.* from public.orders o where o.id = p_transition.order_id $$;
revoke all on function public.order_id(public.order_state_transition) from public, anon;
grant execute on function public.order_id(public.order_state_transition) to authenticated, service_role;

commit;
