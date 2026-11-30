import { randomUUID } from 'node:crypto';
import { persistShopifyOrder } from '@/lib/shopify/orders-sync';
import { createTestPostgresClient } from '@/tests/helpers/postgres-client';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.SUPABASE_URL ?? '';
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', {
  auth: { persistSession: false },
});
const password = 'r1-local-fixture-only';
const identities: { id: string; merchant: string }[] = [];

async function tenant() {
  const email = `r1-${randomUUID()}@example.com`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw created.error ?? new Error('missing user');
  const id = created.data.user.id;
  const account = await admin
    .from('merchant_account')
    .select('id')
    .eq('owner_user_id', id)
    .single();
  if (account.error) throw account.error;
  const merchant = account.data.id as string;
  identities.push({ id, merchant });
  const shop = await admin
    .from('shop')
    .select('id')
    .eq('merchant_account_id', merchant)
    .eq('is_default', true)
    .single();
  if (shop.error) throw shop.error;
  const client = createClient(url, process.env.SUPABASE_ANON_KEY ?? '', {
    auth: { persistSession: false },
  });
  const session = await client.auth.signInWithPassword({ email, password });
  if (session.error) throw session.error;
  return { id, merchant, shop: shop.data.id as string, client };
}

async function seed(table: string, row: Record<string, unknown>): Promise<string> {
  const result = await admin.from(table).insert(row).select('id').single();
  if (result.error) throw result.error;
  return result.data.id as string;
}

describe('R1 relational integrity', () => {
  let a: Awaited<ReturnType<typeof tenant>>;
  let b: Awaited<ReturnType<typeof tenant>>;
  let orders: string[];
  let customers: string[];
  let products: string[];

  beforeAll(async () => {
    a = await tenant();
    b = await tenant();
    const customer = (t: typeof a) => ({
      merchant_account_id: t.merchant,
      shop_id: t.shop,
      full_name: 'Fixture',
      phone: `+221${Math.floor(100000000 + Math.random() * 899999999)}`,
    });
    customers = [
      await seed('customer', customer(a)),
      await seed('customer', customer(a)),
      await seed('customer', customer(b)),
    ];
    const order = (t: typeof a) => ({
      merchant_account_id: t.merchant,
      shop_id: t.shop,
      order_number: randomUUID(),
      total_amount: 1000,
      currency: 'XOF',
    });
    orders = [
      await seed('orders', order(a)),
      await seed('orders', order(a)),
      await seed('orders', order(b)),
    ];
    const product = (t: typeof a) => ({
      merchant_account_id: t.merchant,
      shop_id: t.shop,
      title: randomUUID(),
      unit_cost: 1000,
    });
    products = [
      await seed('product', product(a)),
      await seed('product', product(a)),
      await seed('product', product(b)),
    ];
  }, 30_000);

  afterAll(async () => {
    for (const actor of identities) {
      const account = await admin.from('merchant_account').delete().eq('id', actor.merchant);
      if (account.error) throw account.error;
      const user = await admin.auth.admin.deleteUser(actor.id);
      if (user.error) throw user.error;
    }
  });

  it('validates each replacement and preserves its update, match and deletion contract', async () => {
    const db = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    );
    await db.connect();
    try {
      const expected: Record<string, string> = {
        call_log_order_id_fkey: 'CASCADE',
        delivery_address_customer_id_fkey: 'CASCADE',
        delivery_address_order_id_fkey: 'CASCADE',
        order_line_order_id_fkey: 'CASCADE',
        order_line_product_id_fkey: 'SET NULL (product_id)',
        order_state_transition_order_id_fkey: 'CASCADE',
        orders_customer_id_fkey: 'SET NULL (customer_id)',
      };
      const constraints = await db.query(
        `select conname, pg_get_constraintdef(oid) as definition,
                convalidated, condeferrable, condeferred, confupdtype, confmatchtype
           from pg_constraint where connamespace = 'public'::regnamespace and conname = any($1::text[])`,
        [Object.keys(expected)],
      );
      expect(constraints.rowCount).toBe(7);
      for (const row of constraints.rows) {
        expect(row).toMatchObject({
          convalidated: true,
          condeferrable: false,
          condeferred: false,
          confupdtype: 'a',
          confmatchtype: 's',
        });
        expect(row.definition).toContain(`ON DELETE ${expected[row.conname]}`);
      }
    } finally {
      await db.end();
    }
  });

  it.each(['agent', 'manager'] as const)(
    'hides a customer in another shop from a restricted %s',
    async (role) => {
      const shop = await admin
        .from('shop')
        .insert({
          merchant_account_id: a.merchant,
          shop_domain: `private-${randomUUID()}.internal`,
          scopes: '',
          store_kind: 'manual',
        })
        .select('id')
        .single();
      if (shop.error) throw shop.error;
      const customerId = await seed('customer', {
        merchant_account_id: a.merchant,
        shop_id: shop.data.id,
        full_name: 'Private fixture',
        phone: '+221771234563',
      });
      const orderId = await seed('orders', {
        merchant_account_id: a.merchant,
        shop_id: a.shop,
        customer_id: customerId,
        order_number: randomUUID(),
        total_amount: 1000,
        currency: 'XOF',
      });
      const address = {
        merchant_account_id: a.merchant,
        shop_id: a.shop,
        order_id: orderId,
        quartier_commune: 'Fixture',
        telephone_principal: '+221771234567',
      };
      const ownAddress = await admin.from('delivery_address').insert(address).select('id').single();
      expect(ownAddress.error).toBeNull();
      if (!ownAddress.data) throw new Error('address missing');
      const incompatible = await admin
        .from('delivery_address')
        .update({ customer_id: customerId })
        .eq('id', ownAddress.data.id);
      expect(incompatible.error?.code).toBe('23503');
      const email = `limited-${randomUUID()}@example.com`;
      const user = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (user.error || !user.data.user) throw user.error ?? new Error('user missing');
      const userId = user.data.user.id;
      try {
        const signup = await admin.from('merchant_account').delete().eq('owner_user_id', userId);
        if (signup.error) throw signup.error;
        const member = await admin
          .from('merchant_member')
          .insert({ merchant_account_id: a.merchant, user_id: userId, role });
        if (member.error) throw member.error;
        const removed = await admin
          .from('shop_member')
          .delete()
          .eq('user_id', userId)
          .eq('shop_id', shop.data.id);
        if (removed.error) throw removed.error;
        const client = createClient(url, process.env.SUPABASE_ANON_KEY ?? '', {
          auth: { persistSession: false },
        });
        const login = await client.auth.signInWithPassword({ email, password });
        if (login.error) throw login.error;
        const result = await client
          .from('orders')
          .select('id, customer:customer_id(id, full_name)')
          .eq('id', orderId)
          .single();
        expect(result.error).toBeNull();
        expect(result.data?.customer).toBeNull();
        const hidden = await client.from('customer').select('id').eq('id', customerId);
        expect(hidden.error).toBeNull();
        expect(hidden.data).toEqual([]);
        const own = await client.from('customer').select('id').eq('id', customers[0]);
        expect(own.error).toBeNull();
        expect(own.data).toHaveLength(1);
        const row = await admin.from('orders').select('*').eq('id', orderId).single();
        expect(row.error).toBeNull();
        const computed = await client.rpc('customer_id', { p_order: row.data });
        expect(computed.error).toBeNull();
        expect(computed.data).toEqual([]);
      } finally {
        await admin.from('orders').delete().eq('id', orderId);
        await admin.from('customer').delete().eq('id', customerId);
        await admin
          .from('merchant_member')
          .delete()
          .eq('user_id', userId)
          .eq('merchant_account_id', a.merchant);
        await admin.auth.admin.deleteUser(userId);
      }
    },
  );

  it('reports the existing merchant-wide phone collision on Shopify import', async () => {
    const shop = await admin
      .from('shop')
      .insert({
        merchant_account_id: a.merchant,
        shop_domain: `import-${randomUUID()}.internal`,
        scopes: '',
        store_kind: 'manual',
      })
      .select('id')
      .single();
    if (shop.error) throw shop.error;
    const phone = '+221771234565';
    const existing = await admin
      .from('customer')
      .insert({ merchant_account_id: a.merchant, shop_id: a.shop, phone, phone_e164: phone })
      .select('id')
      .single();
    if (existing.error) throw existing.error;
    const now = new Date().toISOString();
    const result = await persistShopifyOrder({
      merchantAccountId: a.merchant,
      shopId: shop.data.id,
      supabaseServiceClient: admin,
      orderNode: {
        id: `gid://shopify/Order/${Date.now()}`,
        name: 'Fixture',
        createdAt: now,
        updatedAt: now,
        cancelledAt: null,
        displayFinancialStatus: 'PENDING',
        displayFulfillmentStatus: 'UNFULFILLED',
        currentTotalPriceSet: { shopMoney: { amount: '10', currencyCode: 'XOF' } },
        customer: { id: `gid://shopify/Customer/${Date.now()}`, displayName: 'Fixture', phone },
        shippingAddress: null,
        lineItems: { edges: [] },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.origin?.code).toBe('23505');
    expect(result.origin?.constraint).toBe('customer_merchant_phone_e164_unique_idx');
  });

  const references = [
    ['call_log', 'order_id'],
    ['delivery_address', 'customer_id'],
    ['delivery_address', 'order_id'],
    ['order_line', 'order_id'],
    ['order_line', 'product_id'],
    ['orders', 'customer_id'],
    ['order_state_transition', 'order_id'],
  ];

  function payload(table: string, column: string) {
    const scope = { merchant_account_id: a.merchant, shop_id: a.shop };
    const rows: Record<string, Record<string, unknown>> = {
      call_log: { ...scope, agent_user_id: a.id, outcome: 'SANS_REPONSE' },
      delivery_address: {
        ...scope,
        quartier_commune: 'Fixture',
        ville: 'Dakar',
        telephone_principal: '+221771234567',
      },
      order_line: {
        ...scope,
        order_id: orders[0],
        raw_title: 'Fixture',
        qty: 1,
        match_status: 'unresolved',
      },
      orders: { ...scope, order_number: randomUUID(), total_amount: 1000, currency: 'XOF' },
      order_state_transition: {
        ...scope,
        from_status: 'A_APPELER',
        to_status: 'ANNULEE',
        actor_user_id: a.id,
      },
    };
    return {
      row: rows[table],
      parents: column === 'customer_id' ? customers : column === 'product_id' ? products : orders,
    };
  }

  for (const [table, column] of references) {
    it(`${table}.${column}: permits own parent and rejects a foreign parent`, async () => {
      const { row, parents } = payload(table, column);
      const legitimate = await a.client
        .from(table)
        .insert({ ...row, [column]: parents[0] })
        .select('id')
        .single();
      expect(legitimate.error).toBeNull();
      if (!legitimate.data) throw new Error('legitimate row missing');
      const removed = await admin.from(table).delete().eq('id', legitimate.data.id);
      expect(removed.error).toBeNull();
      const foreign = await a.client
        .from(table)
        .insert({ ...row, [column]: parents[2] })
        .select('id')
        .maybeSingle();
      expect(foreign.error?.code).toBe('23503');
      expect(foreign.data).toBeNull();
      const privileged = await admin.from(table).insert({ ...row, [column]: parents[2] });
      expect(privileged.error?.code).toBe('23503');
    });
    it(`${table}.${column}: a privileged update still enforces the reference`, async () => {
      const { row, parents } = payload(table, column);
      const id = await seed(table, { ...row, [column]: parents[0] });
      const foreign = await admin
        .from(table)
        .update({ [column]: parents[2] })
        .eq('id', id);
      expect(foreign.error?.code).toBe('23503');
      const persisted = await admin.from(table).select(column).eq('id', id).single();
      expect(persisted.error).toBeNull();
      expect((persisted.data as unknown as Record<string, unknown> | null)?.[column]).toBe(
        parents[0],
      );
      const removed = await admin.from(table).delete().eq('id', id);
      expect(removed.error).toBeNull();
    });
  }

  for (const [table, column] of [
    ['delivery_address', 'customer_id'],
    ['delivery_address', 'order_id'],
    ['order_line', 'product_id'],
    ['orders', 'customer_id'],
  ]) {
    it(`${table}.${column}: permits own update and rejects a foreign update`, async () => {
      const { row, parents } = payload(table, column);
      const id = await seed(table, { ...row, [column]: parents[0] });
      const legitimate = await a.client
        .from(table)
        .update({ [column]: parents[1] })
        .eq('id', id)
        .select('id');
      expect(legitimate.error).toBeNull();
      expect(legitimate.data).toHaveLength(1);
      const foreign = await a.client
        .from(table)
        .update({ [column]: parents[2] })
        .eq('id', id);
      expect(foreign.error?.code).toBe('23503');
      const persisted = await admin.from(table).select(column).eq('id', id).single();
      expect(persisted.error).toBeNull();
      expect((persisted.data as unknown as Record<string, unknown> | null)?.[column]).toBe(
        parents[1],
      );
      const removed = await admin.from(table).delete().eq('id', id);
      expect(removed.error).toBeNull();
    });
  }

  it('preserves customer deletion semantics and the nested customer relationship', async () => {
    const customerId = await seed('customer', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      full_name: 'Deletion fixture',
      phone: '+221771234561',
    });
    const orderId = await seed('orders', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      customer_id: customerId,
      order_number: randomUUID(),
      total_amount: 1000,
      currency: 'XOF',
    });
    const addressId = await seed('delivery_address', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      customer_id: customerId,
      quartier_commune: 'Fixture',
      telephone_principal: '+221771234567',
    });
    const nested = await a.client
      .from('orders')
      .select('id, customer:customer!orders_customer_id_fkey(id)')
      .eq('id', orderId)
      .single();
    expect(nested.error).toBeNull();
    expect((nested.data?.customer as unknown as { id: string } | null)?.id).toBe(customerId);
    const legacy = await a.client
      .from('orders')
      .select('id, customer:customer_id(id)')
      .eq('id', orderId)
      .single();
    expect(legacy.error).toBeNull();
    const unqualified = await a.client
      .from('orders')
      .select('id, customer(id)')
      .eq('id', orderId)
      .single();
    expect(unqualified.error).toBeNull();
    const scalar = await a.client.from('orders').select('customer_id').eq('id', orderId).single();
    expect(scalar.error).toBeNull();
    expect(scalar.data?.customer_id).toBe(customerId);
    const removed = await admin.from('customer').delete().eq('id', customerId);
    expect(removed.error).toBeNull();
    const order = await admin
      .from('orders')
      .select('customer_id,merchant_account_id,shop_id')
      .eq('id', orderId)
      .single();
    expect(order.error).toBeNull();
    expect(order.data).toMatchObject({
      customer_id: null,
      merchant_account_id: a.merchant,
      shop_id: a.shop,
    });
    const address = await admin
      .from('delivery_address')
      .select('id')
      .eq('id', addressId)
      .maybeSingle();
    expect(address.error).toBeNull();
    expect(address.data).toBeNull();
  });

  it('resolves the nested order relationship by its existing constraint name', async () => {
    const id = await seed('order_state_transition', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      order_id: orders[0],
      from_status: 'A_APPELER',
      to_status: 'ANNULEE',
      actor_user_id: a.id,
    });
    const nested = await a.client
      .from('order_state_transition')
      .select('id, order:orders!order_state_transition_order_id_fkey(id)')
      .eq('id', id)
      .single();
    expect(nested.error).toBeNull();
    expect((nested.data?.order as unknown as { id: string } | null)?.id).toBe(orders[0]);
    const legacy = await a.client
      .from('order_state_transition')
      .select('id, order:order_id(id)')
      .eq('id', id)
      .single();
    expect(legacy.error).toBeNull();
    const unqualified = await a.client
      .from('order_state_transition')
      .select('id, orders(id)')
      .eq('id', id)
      .single();
    expect(unqualified.error).toBeNull();
    const scalar = await a.client
      .from('order_state_transition')
      .select('order_id')
      .eq('id', id)
      .single();
    expect(scalar.error).toBeNull();
    expect(scalar.data?.order_id).toBe(orders[0]);
  });

  it('keeps caller RLS when invoking the customer relationship helper directly', async () => {
    const row = await admin.from('orders').select('*').eq('id', orders[0]).single();
    expect(row.error).toBeNull();
    const own = await a.client.rpc('customer_id', {
      p_order: { ...row.data, customer_id: customers[0] },
    });
    expect(own.error).toBeNull();
    expect(own.data).toHaveLength(1);
    const foreign = await a.client.rpc('customer_id', {
      p_order: { ...row.data, customer_id: customers[2] },
    });
    expect(foreign.error).toBeNull();
    expect(foreign.data).toEqual([]);
  });

  it('keeps caller RLS when invoking the order relationship helper directly', async () => {
    const id = await seed('order_state_transition', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      order_id: orders[0],
      from_status: 'A_APPELER',
      to_status: 'ANNULEE',
      actor_user_id: a.id,
    });
    const row = await admin.from('order_state_transition').select('*').eq('id', id).single();
    expect(row.error).toBeNull();
    const own = await a.client.rpc('order_id', { p_transition: row.data });
    expect(own.error).toBeNull();
    expect(own.data).toHaveLength(1);
    const foreign = await a.client.rpc('order_id', {
      p_transition: { ...row.data, order_id: orders[2] },
    });
    expect(foreign.error).toBeNull();
    expect(foreign.data).toEqual([]);
  });

  it('preserves product SET NULL and rejects changes to a referenced key', async () => {
    const productId = await seed('product', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      title: randomUUID(),
      unit_cost: 1000,
    });
    const lineId = await seed('order_line', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      order_id: orders[0],
      product_id: productId,
      raw_title: 'Fixture',
      qty: 1,
      match_status: 'matched',
    });
    const keyUpdate = await admin.from('product').update({ id: randomUUID() }).eq('id', productId);
    expect(keyUpdate.error?.code).toBe('23503');
    const removed = await admin.from('product').delete().eq('id', productId);
    expect(removed.error).toBeNull();
    const line = await admin
      .from('order_line')
      .select('product_id,merchant_account_id,shop_id')
      .eq('id', lineId)
      .single();
    expect(line.error).toBeNull();
    expect(line.data).toMatchObject({
      product_id: null,
      merchant_account_id: a.merchant,
      shop_id: a.shop,
    });
  });

  it('cascades an order deletion to each dependent relation', async () => {
    const orderId = await seed('orders', {
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      order_number: randomUUID(),
      total_amount: 1000,
      currency: 'XOF',
    });
    const scope = { merchant_account_id: a.merchant, shop_id: a.shop, order_id: orderId };
    const children = [
      [
        'call_log',
        await seed('call_log', { ...scope, agent_user_id: a.id, outcome: 'SANS_REPONSE' }),
      ],
      [
        'delivery_address',
        await seed('delivery_address', {
          ...scope,
          quartier_commune: 'Fixture',
          telephone_principal: '+221771234567',
        }),
      ],
      [
        'order_line',
        await seed('order_line', {
          ...scope,
          raw_title: 'Fixture',
          qty: 1,
          match_status: 'unresolved',
        }),
      ],
      [
        'order_state_transition',
        await seed('order_state_transition', {
          ...scope,
          from_status: 'A_APPELER',
          to_status: 'ANNULEE',
          actor_user_id: a.id,
        }),
      ],
    ];
    const removed = await admin.from('orders').delete().eq('id', orderId);
    expect(removed.error).toBeNull();
    for (const [table, id] of children) {
      const row = await admin.from(table).select('id').eq('id', id).maybeSingle();
      expect(row.error).toBeNull();
      expect(row.data).toBeNull();
    }
  });

  it('derives a missing order-line shop from a non-default parent shop', async () => {
    const shop = await admin
      .from('shop')
      .insert({
        merchant_account_id: a.merchant,
        shop_domain: `r1-${randomUUID()}.internal`,
        access_token_encrypted: 'enc',
        scopes: 'read_orders',
      })
      .select('id')
      .single();
    if (shop.error) throw shop.error;
    const orderId = await seed('orders', {
      merchant_account_id: a.merchant,
      shop_id: shop.data.id,
      order_number: randomUUID(),
      total_amount: 1000,
      currency: 'XOF',
      source: 'shopify',
    });
    const lineId = await seed('order_line', {
      merchant_account_id: a.merchant,
      order_id: orderId,
      raw_title: 'Fixture',
      qty: 1,
      match_status: 'unresolved',
    });
    const line = await admin.from('order_line').select('shop_id').eq('id', lineId).single();
    expect(line.error).toBeNull();
    expect(line.data?.shop_id).toBe(shop.data.id);

    const customer = await seed('customer', {
      merchant_account_id: a.merchant,
      shop_id: shop.data.id,
      full_name: 'Secondary shop fixture',
      phone: '+221771234562',
    });
    const address = await seed('delivery_address', {
      merchant_account_id: a.merchant,
      customer_id: customer,
      quartier_commune: 'Fixture',
      telephone_principal: '+221771234567',
    });
    const addressRow = await admin
      .from('delivery_address')
      .select('shop_id')
      .eq('id', address)
      .single();
    expect(addressRow.error).toBeNull();
    expect(addressRow.data?.shop_id).toBe(shop.data.id);

    const wrongShop = await a.client.from('call_log').insert({
      merchant_account_id: a.merchant,
      shop_id: a.shop,
      order_id: orderId,
      agent_user_id: a.id,
      outcome: 'SANS_REPONSE',
    });
    expect(wrongShop.error?.code).toBe('23503');

    // Current manual-cart contract allows a product from another shop of the same merchant.
    const crossShopProduct = await a.client.from('order_line').insert({
      merchant_account_id: a.merchant,
      shop_id: shop.data.id,
      order_id: orderId,
      product_id: products[0],
      raw_title: 'Fixture',
      qty: 1,
      match_status: 'matched',
    });
    expect(crossShopProduct.error).toBeNull();

    const crossShopCustomer = await a.client.from('orders').insert({
      merchant_account_id: a.merchant,
      shop_id: shop.data.id,
      customer_id: customers[0],
      order_number: randomUUID(),
      total_amount: 1000,
      currency: 'XOF',
    });
    expect(crossShopCustomer.error).toBeNull();

    const resync = await admin.rpc('replace_shopify_order_cart', {
      p_order_id: orderId,
      p_lines: [
        { product_id: null, raw_title: 'Fixture', quantity: 1, match_status: 'unresolved' },
      ],
      p_order_update: {
        order_number: randomUUID(),
        total_amount: 1000,
        currency: 'XOF',
        financial_status: 'PENDING',
        fulfillment_status: 'UNFULFILLED',
        shopify_financial_status: 'PENDING',
        shopify_fulfillment_status: 'UNFULFILLED',
        items_summary: [{ title: 'Fixture', quantity: 1, price: 1000 }],
      },
    });
    expect(resync.error).toBeNull();
    const resyncedLines = await admin.from('order_line').select('shop_id').eq('order_id', orderId);
    expect(resyncedLines.error).toBeNull();
    expect(resyncedLines.data).toEqual([{ shop_id: shop.data.id }]);
  });
});
