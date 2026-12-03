import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ client: null as unknown, shop: '', order: '' }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => state.client }));
vi.mock('@/lib/workspace/store', () => ({ getRequestStoreId: async () => state.shop }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
}));
vi.mock('@/lib/shopify/apps', () => ({
  getShopifyAppForShop: () => ({ clientId: 'synthetic', clientSecret: 'synthetic' }),
}));
vi.mock('@/lib/shopify/token', () => ({
  getValidShopAccessToken: async () => ({ ok: true, accessToken: 'synthetic' }),
  runWithShopifyUnauthorizedRetry: async (
    _admin: unknown,
    _shop: unknown,
    _id: unknown,
    _secret: unknown,
    token: unknown,
    callback: (token: unknown) => unknown,
  ) => callback(token),
}));
vi.mock('@/lib/shopify/products-sync', () => ({ syncProductsForShop: async () => ({ ok: true }) }));
vi.mock('@/lib/shopify/webhook-subscription-reconcile', () => ({
  reconcileShopifyWebhookSubscriptions: async () => ({ ok: true }),
}));
vi.mock('@/lib/shopify/graphql', () => ({
  ShopifyGraphQLHttpError: class extends Error {},
  shopifyGraphQL: async () => ({
    orders: {
      edges: [
        {
          node: {
            cancelledAt: null,
            createdAt: '2026-08-01T00:00:00Z',
            currentTotalPriceSet: { shopMoney: { amount: '15000', currencyCode: 'XOF' } },
            customAttributes: null,
            customer: null,
            displayFinancialStatus: 'PENDING',
            displayFulfillmentStatus: 'UNFULFILLED',
            id: `gid://shopify/Order/${state.order}`,
            lineItems: { edges: [] },
            name: `#${state.order}`,
            note: null,
            shippingAddress: null,
            updatedAt: '2026-08-01T00:00:00Z',
          },
        },
      ],
    },
  }),
}));
vi.mock('@/lib/woocommerce/subscriptions', () => ({
  provisionWooCommerceSubscriptions: async () => ({ ok: true }),
}));
vi.mock('@/lib/connector-credentials/crypto', () => ({
  decryptConnectorCredential: () => 'synthetic',
}));
vi.mock('@/lib/woocommerce/client', () => ({
  WooCommerceClientError: class extends Error {},
  WooCommerceClient: class {
    async readJsonWithHeaders() {
      const timestamp = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/, '');
      return {
        data: [
          {
            id: Number(state.order),
            number: state.order,
            status: 'processing',
            date_created_gmt: timestamp,
            date_modified_gmt: timestamp,
            total: '1250.00',
            currency: 'XOF',
            customer_id: 0,
            billing: {},
            shipping: {},
            line_items: [
              { name: 'Produit synthétique', sku: 'SYN', quantity: 1, total: '1250.00' },
            ],
          },
        ],
        headers: { 'x-wp-total': '1', 'x-wp-totalpages': '1' },
      };
    }
  },
}));

const { syncShopAction } = await import('@/lib/actions/shops');
const { syncOrdersAction } = await import('@/lib/actions/shopify');
const { completeWooCommerceConnectionAction } = await import('@/lib/actions/woocommerce');
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anon = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const admin = createClient<Database>(url, serviceKey, options);
const userIds: string[] = [];
const password = 'SyntheticConnector123!';

async function owner() {
  const email = `a3-sync-${crypto.randomUUID()}@example.com`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw created.error ?? new Error('user missing');
  userIds.push(created.data.user.id);
  const account = await admin
    .from('merchant_account')
    .select('id')
    .eq('owner_user_id', created.data.user.id)
    .single();
  if (account.error || !account.data) throw account.error ?? new Error('account missing');
  const shop = await admin
    .from('shop')
    .select('id')
    .eq('merchant_account_id', account.data.id)
    .eq('is_default', true)
    .single();
  if (shop.error || !shop.data) throw shop.error ?? new Error('shop missing');
  const update = await admin
    .from('shop')
    .update({
      store_kind: 'shopify',
      status: 'active',
      shop_domain: `a3-${crypto.randomUUID()}.myshopify.com`,
    })
    .eq('id', shop.data.id);
  if (update.error) throw update.error;
  const client = createClient<Database>(url, anon, options);
  const login = await client.auth.signInWithPassword({ email, password });
  if (login.error) throw login.error;
  return { id: created.data.user.id, account: account.data.id, shop: shop.data.id, client };
}

afterAll(async () => {
  for (const id of userIds) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});

describe.skipIf(!serviceKey)('A3 — synchronisation Shopify avec champs supplémentaires', () => {
  it('ignore les champs forgés dans les deux actions et écrit la commande dans la boutique de la session', async () => {
    const a = await owner();
    const b = await owner();
    state.client = a.client;
    state.shop = a.shop;
    const extras = {
      merchant_account_id: b.account,
      shop_id: b.shop,
      id: crypto.randomUUID(),
      created_by: b.id,
      role: 'owner',
      status: 'synthetic-forged',
      total_amount: 1,
      is_admin: true,
    };
    for (const action of [syncOrdersAction, syncShopAction]) {
      state.order = `${Date.now()}${Math.floor(Math.random() * 100000)}`;
      const invoke = action as unknown as (input: unknown) => Promise<{ data?: { ok?: boolean } }>;
      const result = await invoke({ shopId: a.shop, ...extras });
      expect(result?.data?.ok).toBe(true);
      const rows = await admin
        .from('orders')
        .select('id,merchant_account_id,shop_id,total_amount,financial_status')
        .eq('shopify_order_id', state.order);
      expect(rows.error).toBeNull();
      expect(rows.data).toHaveLength(1);
      expect(rows.data?.[0]).toMatchObject({
        merchant_account_id: a.account,
        shop_id: a.shop,
        total_amount: 15000,
      });
      expect(rows.data?.[0].id).not.toBe(extras.id);
      expect(rows.data?.[0].financial_status).not.toBe('synthetic-forged');
    }
    const foreignOrders = await admin
      .from('orders')
      .select('id')
      .eq('merchant_account_id', b.account);
    expect(foreignOrders.error).toBeNull();
    expect(foreignOrders.data).toHaveLength(0);
    const audit = await admin
      .from('audit_log')
      .select('actor_user_id')
      .eq('merchant_account_id', a.account)
      .eq('resource_id', a.shop)
      .in('action', ['shop_synced', 'shopify.orders_synced']);
    expect(audit.error).toBeNull();
    expect(audit.data).toHaveLength(2);
    expect(audit.data?.every((row) => row.actor_user_id === a.id)).toBe(true);
    const membership = await admin
      .from('merchant_member')
      .select('role')
      .eq('merchant_account_id', a.account)
      .eq('user_id', a.id)
      .single();
    expect(membership.error).toBeNull();
    expect(membership.data?.role).toBe('owner');
  });
});

describe.skipIf(!serviceKey)('A3 — finalisation WooCommerce avec champs supplémentaires', () => {
  it('ignore les champs étrangers et importe uniquement dans la boutique de la connexion', async () => {
    const a = await owner();
    const b = await owner();
    const shop = await admin
      .from('shop')
      .insert({
        merchant_account_id: a.account,
        shop_domain: `woo-${crypto.randomUUID()}.internal`,
        display_name: 'Woo synthétique',
        store_kind: 'woocommerce',
        status: 'active',
        scopes: '',
        is_default: false,
      })
      .select('id')
      .single();
    if (shop.error || !shop.data) throw shop.error ?? new Error('shop missing');
    const member = await admin
      .from('shop_member')
      .select('id')
      .eq('merchant_account_id', a.account)
      .eq('shop_id', shop.data.id)
      .eq('user_id', a.id)
      .single();
    if (member.error) throw member.error;
    expect(member.data).toBeTruthy();
    const connection = await admin
      .from('store_connection')
      .insert({
        merchant_account_id: a.account,
        shop_id: shop.data.id,
        platform: 'woocommerce',
        external_identifier: `https://${crypto.randomUUID()}.example/`,
        status: 'active',
      })
      .select('id')
      .single();
    if (connection.error || !connection.data)
      throw connection.error ?? new Error('connection missing');
    const credential = await admin.from('store_connection_credential').insert({
      store_connection_id: connection.data.id,
      merchant_account_id: a.account,
      shop_id: shop.data.id,
      scheme: 'basic_consumer',
      key_id: 'fixture',
      consumer_key_encrypted: 'fixture-key',
      consumer_secret_encrypted: 'fixture-secret',
      key_permissions: 'read_write',
    });
    if (credential.error) throw credential.error;
    state.client = a.client;
    state.shop = shop.data.id;
    state.order = String(Date.now());
    const invoke = completeWooCommerceConnectionAction as unknown as (
      input: unknown,
    ) => Promise<{ data?: { ok?: boolean } }>;
    const forgedId = crypto.randomUUID();
    const result = await invoke({
      connectionId: connection.data.id,
      merchant_account_id: b.account,
      shop_id: b.shop,
      id: forgedId,
      created_by: b.id,
      role: 'owner',
      status: 'synthetic-forged',
      total_amount: 1,
      is_admin: true,
    });
    expect(result?.data?.ok).toBe(true);
    const orders = await admin
      .from('orders')
      .select('id,merchant_account_id,shop_id,total_amount,order_number,financial_status')
      .eq('shop_id', shop.data.id);
    expect(orders.error).toBeNull();
    expect(orders.data).toHaveLength(1);
    expect(orders.data?.[0].order_number).toBe(state.order);
    expect(orders.data?.[0].id).not.toBe(forgedId);
    expect(orders.data?.[0].financial_status).not.toBe('synthetic-forged');
    expect(orders.data?.[0]).toMatchObject({
      merchant_account_id: a.account,
      shop_id: shop.data.id,
      total_amount: 1250,
    });
    const foreignOrders = await admin
      .from('orders')
      .select('id')
      .eq('merchant_account_id', b.account);
    expect(foreignOrders.error).toBeNull();
    expect(foreignOrders.data).toHaveLength(0);
    const membership = await admin
      .from('merchant_member')
      .select('role')
      .eq('merchant_account_id', a.account)
      .eq('user_id', a.id)
      .single();
    expect(membership.error).toBeNull();
    expect(membership.data?.role).toBe('owner');
  });
});
