import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestPostgresClient } from '../helpers/postgres-client';

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const users: string[] = [];

describe.skipIf(!key)('A6 — vues et stockage', () => {
  it('les SECURITY DEFINER publics fixent search_path et ne sont pas appelables par anon hors triggers', async () => {
    const pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    );
    await pg.connect();
    try {
      const result = await pg.query(
        `select p.proname, t.typname, p.proconfig, has_function_privilege('anon',p.oid,'EXECUTE') as anon from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_type t on t.oid=p.prorettype where n.nspname='public' and p.prosecdef order by p.proname`,
      );
      expect(result.rows.length).toBeGreaterThan(0);
      for (const row of result.rows) {
        expect(
          (row.proconfig ?? []).some((value: string) => value.startsWith('search_path=')),
          row.proname,
        ).toBe(true);
        if (row.anon) expect(row.typname, row.proname).toBe('trigger');
      }
    } finally {
      await pg.end();
    }
  });

  it('toutes les vues publiques du catalogue exécutent avec les droits de l’appelant', async () => {
    const pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    );
    await pg.connect();
    try {
      const views = await pg.query(
        "select c.relname, c.reloptions from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v' order by c.relname",
      );
      expect(views.rows.length).toBeGreaterThan(0);
      for (const row of views.rows)
        expect(row.reloptions, row.relname).toContain('security_invoker=true');
    } finally {
      await pg.end();
    }
  });

  it('anonyme et utilisateur lié à un livreur ne lisent ni ne listent un objet privé synthétique', async () => {
    const admin = createClient<Database>(url, key, options);
    const password = 'SyntheticSurface123!';
    const email = `a6-driver-${crypto.randomUUID()}@example.com`;
    const driver = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(driver.error).toBeNull();
    if (!driver.data.user) throw new Error('driver fixture missing');
    users.push(driver.data.user.id);
    expect(
      (await admin.from('merchant_account').delete().eq('owner_user_id', driver.data.user.id))
        .error,
    ).toBeNull();
    const owner = await admin.auth.admin.createUser({
      email: `a6-owner-${crypto.randomUUID()}@example.com`,
      password,
      email_confirm: true,
    });
    expect(owner.error).toBeNull();
    if (!owner.data.user) throw new Error('owner fixture missing');
    users.push(owner.data.user.id);
    const account = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', owner.data.user.id)
      .single();
    expect(account.error).toBeNull();
    if (!account.data) throw new Error('merchant fixture missing');
    const foreignEmail = `a6-foreign-owner-${crypto.randomUUID()}@example.com`;
    const foreignOwner = await admin.auth.admin.createUser({
      email: foreignEmail,
      password,
      email_confirm: true,
    });
    expect(foreignOwner.error).toBeNull();
    if (!foreignOwner.data.user) throw new Error('foreign owner fixture missing');
    users.push(foreignOwner.data.user.id);
    const foreignAccount = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', foreignOwner.data.user.id)
      .single();
    expect(foreignAccount.error).toBeNull();
    if (!foreignAccount.data) throw new Error('foreign merchant fixture missing');
    const inserted = await admin.from('driver').insert({
      merchant_account_id: account.data.id,
      user_id: driver.data.user.id,
      full_name: 'Livreur synthétique',
      phone: '+221770000014',
    });
    expect(inserted.error).toBeNull();
    const foreignShop = await admin
      .from('shop')
      .select('id')
      .eq('merchant_account_id', foreignAccount.data.id)
      .eq('is_default', true)
      .single();
    expect(foreignShop.error).toBeNull();
    if (!foreignShop.data) throw new Error('foreign shop fixture missing');
    const foreignDriver = await admin
      .from('driver')
      .insert({
        merchant_account_id: foreignAccount.data.id,
        full_name: 'Livreur étranger synthétique',
        phone: '+221770000020',
      })
      .select('id')
      .single();
    expect(foreignDriver.error).toBeNull();
    if (!foreignDriver.data) throw new Error('foreign driver fixture missing');
    expect(
      (
        await admin.from('driver_shop').insert({
          merchant_account_id: foreignAccount.data.id,
          shop_id: foreignShop.data.id,
          driver_id: foreignDriver.data.id,
        })
      ).error,
    ).toBeNull();
    const signed = createClient<Database>(url, anonKey, options);
    const login = await signed.auth.signInWithPassword({ email, password });
    expect(login.error).toBeNull();
    if (!login.data.session) throw new Error('driver session missing');
    const anonymous = createClient<Database>(url, anonKey, options);
    const ownerClient = createClient<Database>(url, anonKey, options);
    expect(
      (
        await ownerClient.auth.signInWithPassword({
          email: foreignEmail,
          password,
        })
      ).error,
    ).toBeNull();
    const roleProbes = [
      {
        name: 'current_member_role',
        args: { p_account: foreignAccount.data.id },
        positive: 'owner',
        denied: null,
      },
      {
        name: 'current_shop_role',
        args: { p_shop_id: foreignShop.data.id },
        positive: 'owner',
        denied: null,
      },
      {
        name: 'is_member_of',
        args: { p_merchant_account_id: foreignAccount.data.id },
        positive: true,
        denied: false,
      },
      {
        name: 'is_shop_member_of',
        args: { p_shop_id: foreignShop.data.id },
        positive: true,
        denied: false,
      },
    ] as const;
    for (const probe of roleProbes) {
      const call = (client: typeof ownerClient) =>
        (
          client.rpc as unknown as (
            name: string,
            args: object,
          ) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
        )(probe.name, probe.args);
      const positiveRole = await call(ownerClient);
      expect(positiveRole.error, probe.name).toBeNull();
      expect(positiveRole.data, probe.name).toBe(probe.positive);
      const driverRole = await call(signed);
      expect(driverRole.error, probe.name).toBeNull();
      expect(driverRole.data, probe.name).toBe(probe.denied);
      const anonymousRole = await call(anonymous);
      if (anonymousRole.error) expect(anonymousRole.error.code, probe.name).toBe('42501');
      else expect(anonymousRole.data, probe.name).toBe(probe.denied);
    }
    const args = {
      p_merchant_account_id: foreignAccount.data.id,
      p_driver_id: foreignDriver.data.id,
      p_shop_id: foreignShop.data.id,
    };
    const positive = await ownerClient.rpc('is_driver_in_shop', args);
    expect(positive.error).toBeNull();
    expect(positive.data).toBe(true);
    const visibleStore = await ownerClient.rpc('get_my_store', {
      p_shop_id: foreignShop.data.id,
    });
    expect(visibleStore.error).toBeNull();
    expect(visibleStore.data).toHaveLength(1);
    const delivered = await admin
      .from('orders')
      .insert({
        merchant_account_id: foreignAccount.data.id,
        shop_id: foreignShop.data.id,
        order_number: `a6-${crypto.randomUUID()}`,
        total_amount: 100,
        items_summary: [{ title: 'Produit étranger synthétique', quantity: 2, price: 50 }],
        currency: 'XOF',
        order_state: 'open',
        call_state: 'validated',
        delivery_state: 'delivered',
        cash_state: 'collected',
        assigned_driver_id: foreignDriver.data.id,
        payment_channel_at_delivery: 'ESPECES',
        cash_collectable_minor: 100,
        cash_collected_at: new Date().toISOString(),
      })
      .select('id')
      .single();
    expect(delivered.error).toBeNull();
    if (!delivered.data) throw new Error('foreign order missing');
    const foreignProduct = await admin
      .from('product')
      .insert({
        merchant_account_id: foreignAccount.data.id,
        shop_id: foreignShop.data.id,
        title: 'Produit B synthétique',
      })
      .select('id')
      .single();
    expect(foreignProduct.error).toBeNull();
    if (!foreignProduct.data) throw new Error('foreign product missing');
    const foreignLine = await admin.from('order_line').insert({
      merchant_account_id: foreignAccount.data.id,
      shop_id: foreignShop.data.id,
      order_id: delivered.data.id,
      product_id: foreignProduct.data.id,
      raw_title: 'Produit B synthétique',
      qty: 2,
      match_status: 'matched',
    });
    expect(foreignLine.error).toBeNull();
    const componentArgs = { p_order_id: delivered.data.id };
    const componentPositive = await ownerClient.rpc(
      'resolve_order_required_component_quantities',
      componentArgs,
    );
    expect(componentPositive.error).toBeNull();
    expect(componentPositive.data).toEqual([
      { product_id: foreignProduct.data.id, required_qty: 2 },
    ]);
    const componentForeign = await signed.rpc(
      'resolve_order_required_component_quantities',
      componentArgs,
    );
    expect(componentForeign.error).toBeNull();
    expect(componentForeign.data).toEqual([]);
    const componentAnonymous = await anonymous.rpc(
      'resolve_order_required_component_quantities',
      componentArgs,
    );
    expect(componentAnonymous.error?.code).toBe('42501');
    const foreignCustomer = await admin
      .from('customer')
      .insert({
        merchant_account_id: foreignAccount.data.id,
        shop_id: foreignShop.data.id,
        full_name: 'Client B synthétique',
        phone: '+221770000023',
      })
      .select('id')
      .single();
    expect(foreignCustomer.error).toBeNull();
    if (!foreignCustomer.data) throw new Error('foreign customer missing');
    for (let index = 0; index < 2; index++) {
      const refusal = await admin.from('orders').insert({
        merchant_account_id: foreignAccount.data.id,
        shop_id: foreignShop.data.id,
        customer_id: foreignCustomer.data.id,
        order_number: `a6-refusal-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        delivery_state: 'failed',
      });
      expect(refusal.error).toBeNull();
    }
    const refuserArgs = { p_merchant_id: foreignAccount.data.id, p_limit: 10 };
    const refuserPositive = await ownerClient.rpc('list_repeated_refusers', refuserArgs);
    expect(refuserPositive.error).toBeNull();
    expect(refuserPositive.data?.some((row) => row.customer_id === foreignCustomer.data.id)).toBe(
      true,
    );
    const refuserForeign = await signed.rpc('list_repeated_refusers', refuserArgs);
    expect(refuserForeign.error).toBeNull();
    expect(refuserForeign.data).toEqual([]);
    const refuserAnonymous = await anonymous.rpc('list_repeated_refusers', refuserArgs);
    expect(refuserAnonymous.error?.code).toBe('42501');
    const cashArgs = { p_merchant: foreignAccount.data.id };
    const financeArgs = {
      p_merchant: foreignAccount.data.id,
      p_shop_id: foreignShop.data.id,
      p_from: new Date(Date.now() - 86400000).toISOString(),
      p_to: new Date(Date.now() + 86400000).toISOString(),
    };
    const cashPositive = await ownerClient.rpc('cash_aging', cashArgs);
    expect(cashPositive.error).toBeNull();
    expect(cashPositive.data?.some((row) => row.driver_id === foreignDriver.data.id)).toBe(true);
    const financePositive = await ownerClient.rpc('finance_kpis', financeArgs);
    expect(financePositive.error).toBeNull();
    expect(financePositive.data?.length).toBeGreaterThan(0);
    const dashboardArgs = {
      p_merchant_id: foreignAccount.data.id,
      p_shop_id: foreignShop.data.id,
      p_from: financeArgs.p_from,
      p_to: financeArgs.p_to,
    };
    for (const name of [
      'get_dashboard_cod_breakdown',
      'get_dashboard_top_products',
      'get_loss_analytics_joins',
    ] as const) {
      const positiveAggregate = await ownerClient.rpc(name, dashboardArgs);
      expect(positiveAggregate.error, name).toBeNull();
      const expectedMarker =
        name === 'get_dashboard_cod_breakdown'
          ? 'LIVREE'
          : name === 'get_dashboard_top_products'
            ? 'Produit étranger synthétique'
            : foreignDriver.data.id;
      expect(JSON.stringify(positiveAggregate.data), name).toContain(expectedMarker);
      const foreignAggregate = await signed.rpc(name, dashboardArgs);
      expect(foreignAggregate.error, name).toBeNull();
      if (name === 'get_loss_analytics_joins') {
        expect(foreignAggregate.data, name).toEqual({ orderLines: [], customers: [], drivers: [] });
      } else {
        expect(foreignAggregate.data, name).toEqual([]);
      }
      const anonymousAggregate = await anonymous.rpc(name, dashboardArgs);
      expect(anonymousAggregate.error?.code, name).toBe('42501');
    }
    const priorityOrder = await admin.from('orders').insert({
      merchant_account_id: foreignAccount.data.id,
      shop_id: foreignShop.data.id,
      order_number: `a6-priority-${crypto.randomUUID()}`,
      total_amount: 100,
      currency: 'XOF',
      order_state: 'open',
      call_state: 'to_call',
      delivery_state: 'unassigned',
      cash_state: 'not_due',
    });
    expect(priorityOrder.error).toBeNull();
    for (const [name, params, marker] of [
      [
        'customer_id',
        { p_order: { customer_id: foreignCustomer.data.id } },
        foreignCustomer.data.id,
      ],
      ['order_id', { p_transition: { order_id: delivered.data.id } }, delivered.data.id],
    ] as const) {
      const call = (client: typeof ownerClient) =>
        (
          client.rpc as unknown as (
            name: string,
            args: object,
          ) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
        )(name, params);
      const own = await call(ownerClient);
      const foreign = await call(signed);
      const noSession = await call(anonymous);
      expect(own.error, name).toBeNull();
      expect(JSON.stringify(own.data), name).toContain(marker);
      expect(foreign.error, name).toBeNull();
      expect(foreign.data, name).toEqual([]);
      expect(noSession.error?.code, name).toBe('42501');
    }
    const mutationCall = (client: typeof ownerClient, name: string, params: object) =>
      (
        client.rpc as unknown as (
          name: string,
          args: object,
        ) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
      )(name, params);
    const note = `a6-${crypto.randomUUID()}`;
    const noteOwner = await mutationCall(ownerClient, 'set_order_note', {
      p_order_id: delivered.data.id,
      p_note: note,
    });
    expect(noteOwner.error).toBeNull();
    expect(noteOwner.data).toBe(note);
    const orderBefore = await admin.from('orders').select('*').eq('id', delivered.data.id).single();
    expect(orderBefore.error).toBeNull();
    for (const client of [signed, anonymous]) {
      const denied = await mutationCall(client, 'set_order_note', {
        p_order_id: delivered.data.id,
        p_note: `a6-${crypto.randomUUID()}`,
      });
      expect(denied.error).not.toBeNull();
    }
    const orderAfter = await admin.from('orders').select('*').eq('id', delivered.data.id).single();
    expect(orderAfter.error).toBeNull();
    expect(orderAfter.data).toEqual(orderBefore.data);
    const numberArgs = { p_merchant_account_id: foreignAccount.data.id };
    const numberOwner = await mutationCall(ownerClient, 'reserve_manual_order_number', numberArgs);
    expect(numberOwner.error).toBeNull();
    expect(numberOwner.data).toMatch(/^M-[0-9]+$/);
    const numberBefore = await admin
      .from('manual_order_number_counter')
      .select('*')
      .eq('merchant_account_id', foreignAccount.data.id)
      .single();
    expect(numberBefore.error).toBeNull();
    for (const client of [signed, anonymous]) {
      const denied = await mutationCall(client, 'reserve_manual_order_number', numberArgs);
      expect(denied.error).not.toBeNull();
    }
    const numberAfter = await admin
      .from('manual_order_number_counter')
      .select('*')
      .eq('merchant_account_id', foreignAccount.data.id)
      .single();
    expect(numberAfter.error).toBeNull();
    expect(numberAfter.data).toEqual(numberBefore.data);
    const auditKey = `a6-${crypto.randomUUID()}`;
    const auditArgs = {
      p_tenant_id: foreignAccount.data.id,
      p_shop_id: foreignShop.data.id,
      p_actor_kind: 'human',
      p_service_kind: null,
      p_action: 'view_detail',
      p_data_category: 'customer_identity',
      p_purpose: 'order_fulfillment',
      p_outcome: 'succeeded',
      p_resource_type: 'customer',
      p_resource_id: null,
      p_surface: 'server_action',
      p_metadata: { source: 'a6_test' },
      p_idempotency_key: auditKey,
    };
    const writeCall = (client: typeof ownerClient, name: string, params: object) =>
      (
        client.rpc as unknown as (
          name: string,
          args: object,
        ) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
      )(name, params);
    const auditOwner = await writeCall(ownerClient, 'log_pcd_access_event', auditArgs);
    expect(auditOwner.error).toBeNull();
    const foreignAuditKey = `a6-${crypto.randomUUID()}`;
    const auditForeign = await writeCall(signed, 'log_pcd_access_event', {
      ...auditArgs,
      p_idempotency_key: foreignAuditKey,
    });
    expect(auditForeign.error).not.toBeNull();
    const auditAnonymousKey = `a6-${crypto.randomUUID()}`;
    const auditAnon = await writeCall(anonymous, 'log_pcd_access_event', {
      ...auditArgs,
      p_idempotency_key: auditAnonymousKey,
    });
    expect(auditAnon.error).not.toBeNull();
    const auditRows = await admin
      .from('pcd_access_audit')
      .select('idempotency_key')
      .in('idempotency_key', [auditKey, foreignAuditKey, auditAnonymousKey]);
    expect(auditRows.error).toBeNull();
    expect(auditRows.data).toEqual([{ idempotency_key: auditKey }]);
    const quotaArgs = {
      p_tenant_id: foreignAccount.data.id,
      p_shop_id: foreignShop.data.id,
      p_actor_kind: 'human',
      p_service_kind: null,
      p_action: 'search',
    };
    const quotaOwner = await writeCall(ownerClient, 'consume_pcd_access_quota', quotaArgs);
    expect(quotaOwner.error).toBeNull();
    const quotaBefore = await admin
      .from('pcd_access_quota_bucket')
      .select('*')
      .eq('tenant_id', foreignAccount.data.id)
      .eq('action', 'search')
      .order('id');
    expect(quotaBefore.error).toBeNull();
    expect(quotaBefore.data?.length).toBeGreaterThan(0);
    const quotaForeign = await writeCall(signed, 'consume_pcd_access_quota', quotaArgs);
    expect(quotaForeign.error).not.toBeNull();
    const quotaAnon = await writeCall(anonymous, 'consume_pcd_access_quota', quotaArgs);
    expect(quotaAnon.error).not.toBeNull();
    const quotaAfter = await admin
      .from('pcd_access_quota_bucket')
      .select('*')
      .eq('tenant_id', foreignAccount.data.id)
      .eq('action', 'search')
      .order('id');
    expect(quotaAfter.error).toBeNull();
    expect(quotaAfter.data).toEqual(quotaBefore.data);
    const toolName = `a6-${crypto.randomUUID()}`;
    const toolArgs = {
      p_merchant_account_id: foreignAccount.data.id,
      p_user_role: 'owner',
      p_tool_name: toolName,
      p_tool_args: {},
      p_allowed: true,
    };
    const toolOwner = await writeCall(ownerClient, 'log_ia_tool_audit', toolArgs);
    expect(toolOwner.error).toBeNull();
    expect(typeof toolOwner.data).toBe('string');
    const toolForeign = await writeCall(signed, 'log_ia_tool_audit', toolArgs);
    expect(toolForeign.error).toBeNull();
    expect(toolForeign.data).toBeNull();
    const toolAnon = await writeCall(anonymous, 'log_ia_tool_audit', toolArgs);
    expect(toolAnon.error?.code).toBe('42501');
    const toolRows = await admin.from('ia_tool_audit').select('id').eq('tool_name', toolName);
    expect(toolRows.error).toBeNull();
    expect(toolRows.data).toEqual([{ id: toolOwner.data }]);
    const countArgs = {
      p_merchant_account_id: foreignAccount.data.id,
      p_since: new Date(Date.now() - 86400000).toISOString(),
    };
    const countOwner = await writeCall(ownerClient, 'ia_count_recent_tool_calls', countArgs);
    expect(countOwner.error).toBeNull();
    expect(countOwner.data).toBeGreaterThan(0);
    const countForeign = await writeCall(signed, 'ia_count_recent_tool_calls', countArgs);
    expect(countForeign.error).toBeNull();
    expect(countForeign.data).toBe(0);
    const countAnon = await writeCall(anonymous, 'ia_count_recent_tool_calls', countArgs);
    expect(countAnon.error?.code).toBe('42501');
    const stockSeed = await admin.from('product_stock').insert({
      merchant_account_id: foreignAccount.data.id,
      shop_id: foreignShop.data.id,
      product_id: foreignProduct.data.id,
      qty_on_hand: 10,
      unit_cost: 42,
    });
    expect(stockSeed.error).toBeNull();
    const moveSeed = await admin.from('stock_movement').insert({
      merchant_account_id: foreignAccount.data.id,
      shop_id: foreignShop.data.id,
      product_id: foreignProduct.data.id,
      order_id: delivered.data.id,
      movement_type: 'sold',
      qty: 1,
      unit_cost: 42,
      created_by: foreignOwner.data.user.id,
      idempotency_key: `a6-${crypto.randomUUID()}`,
    });
    expect(moveSeed.error).toBeNull();
    for (const [name, params] of [
      [
        'ia_product_cump',
        { p_merchant: foreignAccount.data.id, p_product_ids: [foreignProduct.data.id] },
      ],
      [
        'ia_finance_cost_movements',
        { p_merchant: foreignAccount.data.id, p_order_ids: [delivered.data.id] },
      ],
    ] as const) {
      const own = await writeCall(ownerClient, name, params);
      const foreign = await writeCall(signed, name, params);
      const noSession = await writeCall(anonymous, name, params);
      expect(own.error, name).toBeNull();
      expect(JSON.stringify(own.data), name).toContain(foreignProduct.data.id);
      expect(foreign.error, name).toBeNull();
      expect(foreign.data, name).toEqual([]);
      expect(noSession.error?.code, name).toBe('42501');
    }
    const movementArgs = {
      p_merchant_account_id: foreignAccount.data.id,
      p_product_id: foreignProduct.data.id,
      p_expected_shop_id: foreignShop.data.id,
      p_created_by: foreignOwner.data.user.id,
      p_movement_type: 'manual_adjustment',
      p_qty: 1,
      p_idempotency_key: crypto.randomUUID(),
      p_reason: 'a6 synthetic',
    };
    const movementOwner = await mutationCall(ownerClient, 'post_stock_movement', movementArgs);
    expect(movementOwner.error).toBeNull();
    const stockBefore = await admin
      .from('product_stock')
      .select('*')
      .eq('product_id', foreignProduct.data.id)
      .single();
    const movementsBefore = await admin
      .from('stock_movement')
      .select('*')
      .eq('product_id', foreignProduct.data.id)
      .order('id');
    expect(stockBefore.error).toBeNull();
    expect(movementsBefore.error).toBeNull();
    for (const client of [signed, anonymous]) {
      const denied = await mutationCall(client, 'post_stock_movement', {
        ...movementArgs,
        p_idempotency_key: crypto.randomUUID(),
      });
      expect(denied.error).not.toBeNull();
    }
    const stockAfter = await admin
      .from('product_stock')
      .select('*')
      .eq('product_id', foreignProduct.data.id)
      .single();
    const movementsAfter = await admin
      .from('stock_movement')
      .select('*')
      .eq('product_id', foreignProduct.data.id)
      .order('id');
    expect(stockAfter.error).toBeNull();
    expect(movementsAfter.error).toBeNull();
    expect(stockAfter.data).toEqual(stockBefore.data);
    expect(movementsAfter.data).toEqual(movementsBefore.data);
    for (const name of ['get_app_bootstrap', 'list_my_stores'] as const) {
      const own = await mutationCall(ownerClient, name, {});
      const foreign = await mutationCall(signed, name, {});
      const noSession = await mutationCall(anonymous, name, {});
      expect(own.error, name).toBeNull();
      expect(JSON.stringify(own.data), name).toContain(foreignShop.data.id);
      expect(foreign.error, name).toBeNull();
      expect(JSON.stringify(foreign.data), name).not.toContain(foreignAccount.data.id);
      expect(JSON.stringify(foreign.data), name).not.toContain(foreignShop.data.id);
      expect(noSession.error?.code, name).toBe('42501');
    }
    const auditSnapshot = await admin
      .from('pcd_access_audit')
      .select('*')
      .eq('tenant_id', foreignAccount.data.id)
      .order('id');
    expect(auditSnapshot.error).toBeNull();
    expect(auditSnapshot.data?.length).toBeGreaterThan(0);
    for (const client of [ownerClient, signed, anonymous]) {
      const purge = await mutationCall(client, 'purge_pcd_access_audit', {
        p_before: new Date(Date.now() + 86400000).toISOString(),
        p_batch_size: 10,
      });
      expect(purge.error).not.toBeNull();
    }
    const auditRetained = await admin
      .from('pcd_access_audit')
      .select('*')
      .eq('tenant_id', foreignAccount.data.id)
      .order('id');
    expect(auditRetained.error).toBeNull();
    expect(auditRetained.data).toEqual(auditSnapshot.data);
    const purgeService = await mutationCall(admin, 'purge_pcd_access_audit', {
      p_before: '1970-01-01T00:00:00Z',
      p_batch_size: 10,
    });
    expect(purgeService.error).toBeNull();
    const tenantProbes = [
      [
        'get_customer_reliability',
        { p_merchant_id: foreignAccount.data.id, p_customer_id: foreignCustomer.data.id },
      ],
      [
        'get_store_customer_reliability',
        {
          p_merchant_id: foreignAccount.data.id,
          p_shop_id: foreignShop.data.id,
          p_customer_id: foreignCustomer.data.id,
        },
      ],
      [
        'list_store_customer_reliability',
        {
          p_merchant_id: foreignAccount.data.id,
          p_shop_id: foreignShop.data.id,
          p_limit: 20,
          p_offset: 0,
        },
      ],
      [
        'get_driver_cash_outstanding_orders',
        { p_merchant_id: foreignAccount.data.id, p_driver_id: foreignDriver.data.id },
      ],
      [
        'get_driver_cash_consolidation',
        {
          p_merchant_id: foreignAccount.data.id,
          p_driver_id: foreignDriver.data.id,
          p_shop_id: foreignShop.data.id,
        },
      ],
      ['get_order_view_counts', dashboardArgs],
      ['list_orders_keyset', { ...dashboardArgs, p_view: 'toutes', p_limit: 25 }],
    ] as const;
    for (const [name, params] of tenantProbes) {
      const call = (client: typeof ownerClient, args: object = params) =>
        (
          client.rpc as unknown as (
            name: string,
            args: object,
          ) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
        )(name, args);
      const own = await call(ownerClient);
      const foreign = await call(signed);
      const noSession = await call(anonymous);
      const data = JSON.stringify(own.data);
      expect(own.error, name).toBeNull();
      expect(noSession.error?.code, name).toBe('42501');
      if (name.startsWith('get_driver_cash_')) {
        expect(data, name).toContain(foreignDriver.data.id);
        expect(foreign.error?.code, name).toBe('42501');
      } else {
        expect(foreign.error, name).toBeNull();
        expect(own.data, name).not.toEqual(foreign.data);
        const absent = await call(signed, { ...params, p_merchant_id: crypto.randomUUID() });
        expect(absent.error, name).toBeNull();
        expect(foreign.data, name).toEqual(absent.data);
        if (name.includes('customer_reliability'))
          expect(data, name).toContain(foreignCustomer.data.id);
        if (name === 'list_orders_keyset') expect(data, name).toContain(delivered.data.id);
      }
    }
    const extraProbes = [
      ['get_dashboard_cash_collected_total', dashboardArgs],
      ['get_dashboard_deliveries_by_product', dashboardArgs],
      [
        'get_dashboard_kpi',
        { p_merchant_id: foreignAccount.data.id, p_shop_id: foreignShop.data.id },
      ],
      [
        'get_dashboard_priority_counts',
        {
          p_merchant_id: foreignAccount.data.id,
          p_shop_id: foreignShop.data.id,
          p_since: financeArgs.p_from,
          p_until: financeArgs.p_to,
        },
      ],
      ['get_dashboard_shop_performance', dashboardArgs],
      ['get_report_driver_cash_pending', dashboardArgs],
      ['get_report_revenue_by_day', dashboardArgs],
      ['get_report_status_breakdown', dashboardArgs],
      ['get_report_top_products', dashboardArgs],
    ] as const;
    for (const [name, params] of extraProbes) {
      const call = (client: typeof ownerClient, args: object = params) =>
        (
          client.rpc as unknown as (
            name: string,
            args: object,
          ) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
        )(name, args);
      const own = await call(ownerClient);
      const foreign = await call(signed);
      const noSession = await call(anonymous);
      expect(own.error, name).toBeNull();
      expect(noSession.error?.code, name).toBe('42501');
      if (name === 'get_dashboard_priority_counts') {
        expect(own.data, name).toMatchObject({ a_appeler: 1 });
        expect(foreign.error, name).toBeNull();
        expect(foreign.data, name).toMatchObject({
          a_appeler: 0,
          a_rappeler: 0,
          en_livraison: 0,
          annulees_retours: 0,
        });
      } else if (name === 'get_dashboard_kpi') {
        expect(JSON.stringify(own.data), name).toMatch(/100|Produit étranger synthétique/);
        expect(foreign.error, name).toBeNull();
        const absent = await call(signed, {
          p_merchant_id: crypto.randomUUID(),
          p_shop_id: foreignShop.data.id,
        });
        expect(absent.error, name).toBeNull();
        expect(foreign.data, name).toEqual(absent.data);
      } else {
        const marker =
          name === 'get_dashboard_deliveries_by_product'
            ? foreignProduct.data.id
            : name === 'get_dashboard_shop_performance'
              ? foreignShop.data.id
              : null;
        if (marker) expect(JSON.stringify(own.data), name).toContain(marker);
        else expect(JSON.stringify(own.data), name).toMatch(/100|Produit étranger synthétique/);
        expect(foreign.error?.code, name).toBe('42501');
      }
    }
    for (const name of ['cash_aging', 'finance_kpis'] as const) {
      const params = name === 'cash_aging' ? cashArgs : financeArgs;
      const noSession = await anonymous.rpc(name, params);
      expect(noSession.error?.code).toBe('42501');
      const foreignSession = await signed.rpc(name, params);
      expect(foreignSession.error).toBeNull();
      expect(foreignSession.data).toEqual([]);
    }
    const anonymousProbe = await anonymous.rpc('is_driver_in_shop', args);
    expect(anonymousProbe.error?.code).toBe('42501');
    const anonymousStore = await anonymous.rpc('get_my_store', {
      p_shop_id: foreignShop.data.id,
    });
    expect(anonymousStore.error?.code).toBe('42501');
    const driverProbe = await signed.rpc('is_driver_in_shop', args);
    expect(driverProbe.error).toBeNull();
    expect(driverProbe.data).toBe(false);
    const driverStore = await signed.rpc('get_my_store', {
      p_shop_id: foreignShop.data.id,
    });
    expect(driverStore.error).toBeNull();
    expect(driverStore.data).toEqual([]);
    for (const token of [anonKey, login.data.session.access_token]) {
      const response = await fetch(`${url}/graphql/v1`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: 'query { __schema { queryType { fields { name } } } }',
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data).toBeUndefined();
      expect(body.errors).toEqual([{ message: 'pg_graphql extension is not enabled.' }]);
    }
    const buckets = await admin.storage.listBuckets();
    expect(buckets.error).toBeNull();
    if (!buckets.data) throw new Error('bucket listing unavailable');
    expect(buckets.data.length).toBeGreaterThan(0);
    let privateBuckets = 0;
    for (const bucket of buckets.data) {
      if (bucket.public) continue;
      privateBuckets += 1;
      const filename = `a6-${crypto.randomUUID()}.json`;
      const name = `${foreignAccount.data.id}/${filename}`;
      const content = JSON.stringify({
        marker: `private-${crypto.randomUUID()}`,
      });
      const uploaded = await admin.storage
        .from(bucket.id)
        .upload(name, new Blob([content], { type: 'application/json' }));
      expect(uploaded.error).toBeNull();
      try {
        const control = await admin.storage.from(bucket.id).download(name);
        expect(control.error).toBeNull();
        expect(await control.data?.text()).toBe(content);
        for (const client of [anonymous, signed]) {
          const listing = await client.storage
            .from(bucket.id)
            .list(foreignAccount.data.id, { search: filename });
          expect(listing.data ?? []).toEqual([]);
          const download = await client.storage.from(bucket.id).download(name);
          expect(download.data).toBeNull();
          expect(download.error).not.toBeNull();
        }
      } finally {
        expect((await admin.storage.from(bucket.id).remove([name])).error).toBeNull();
      }
    }
    expect(privateBuckets).toBeGreaterThan(0);
  });
});

afterAll(async () => {
  if (!key) return;
  const admin = createClient<Database>(url, key, options);
  for (const id of users) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});
