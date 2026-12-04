import { randomUUID } from 'node:crypto';
import type { Database } from '@/lib/supabase/database.types';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestPostgresClient, createTestPostgresClient } from '../helpers/postgres-client';

const h = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => h.session }));
vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  },
}));
vi.mock('@/lib/actions/safe-action', () => {
  const chain = { metadata: () => chain, inputSchema: () => chain, action: () => undefined };
  return { authActionClient: chain };
});

type Client = SupabaseClient<Database>;
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const service = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anon = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const password = `test-${randomUUID()}`;
const users: string[] = [];
let admin: Client;
let pg: TestPostgresClient;
let action: typeof import('@/lib/actions/dashboard').getDashboardCashCollectedByProduct;
let tenant: string;
let shopA: string;
let shopB: string;
let ownerEmail: string;
const period = { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-02-01T00:00:00Z') };

async function user() {
  const email = `cash-audit-${randomUUID()}@example.com`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !data.user) throw error ?? new Error('user missing');
  users.push(data.user.id);
  return { id: data.user.id, email };
}
async function login(email: string) {
  const client = createClient<Database>(url, anon, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  h.session = client;
  return client;
}
describe('Tableau — accès boutique réel', () => {
  beforeAll(async () => {
    if (!url || !service || !anon) throw new Error('local credentials required');
    admin = createClient<Database>(url, service, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
      'SUPABASE_DB_URL',
    );
    await pg.connect();
    const owner = await user();
    ownerEmail = owner.email;
    const account = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', owner.id)
      .single();
    if (!account.data) throw account.error ?? new Error('account missing');
    tenant = account.data.id;
    const first = await admin
      .from('shop')
      .select('id')
      .eq('merchant_account_id', tenant)
      .eq('is_default', true)
      .single();
    const second = await admin
      .from('shop')
      .insert({
        merchant_account_id: tenant,
        shop_domain: `cash-audit-${randomUUID()}.internal`,
        store_kind: 'manual',
        is_default: false,
      })
      .select('id')
      .single();
    if (!first.data || !second.data) throw first.error ?? second.error ?? new Error('shop missing');
    shopA = first.data.id;
    shopB = second.data.id;
    for (const [shop, amount] of [
      [shopA, 100],
      [shopB, 200],
    ] as const) {
      const product = await admin
        .from('product')
        .insert({
          merchant_account_id: tenant,
          shop_id: shop,
          title: `synthetic-${amount}`,
          unit_cost: 1,
        })
        .select('id')
        .single();
      if (!product.data) throw product.error ?? new Error('product missing');
      const order = await admin
        .from('orders')
        .insert({
          merchant_account_id: tenant,
          shop_id: shop,
          order_number: randomUUID(),
          total_amount: amount,
          currency: 'XOF',
          cod_status: 'LIVREE',
          order_state: 'open',
          call_state: 'validated',
          delivery_state: 'delivered',
          cash_state: 'collected',
          cash_collected_at: '2026-01-10T00:00:00Z',
          items_summary: [{ title: `synthetic-${amount}`, quantity: 1, price: amount }],
        })
        .select('id')
        .single();
      if (!order.data) throw order.error ?? new Error('order missing');
      const line = await admin.from('order_line').insert({
        merchant_account_id: tenant,
        shop_id: shop,
        order_id: order.data.id,
        product_id: product.data.id,
        qty: 1,
        raw_title: `synthetic-${amount}`,
        match_status: 'matched',
      });
      if (line.error) throw line.error;
    }
    action = (await import('@/lib/actions/dashboard')).getDashboardCashCollectedByProduct;
  }, 120000);
  afterAll(async () => {
    await pg?.end();
    await Promise.all(users.map((id) => admin.auth.admin.deleteUser(id)));
  });
  it('manager exclu de B : refus direct et consolidation limitée aux boutiques accessibles', async () => {
    const member = await user();
    await pg.query('delete from public.merchant_account where owner_user_id = $1', [member.id]);
    await pg.query(
      "insert into public.merchant_member (merchant_account_id, user_id, role) values ($1, $2, 'manager')",
      [tenant, member.id],
    );
    await pg.query('delete from public.shop_member where user_id = $1', [member.id]);
    await pg.query(
      "insert into public.shop_member (merchant_account_id, shop_id, user_id, role) values ($1, $2, $3, 'manager')",
      [tenant, shopA, member.id],
    );
    const client = await login(member.email);
    const hidden = await client.from('orders').select('id').eq('shop_id', shopB);
    expect(hidden.error).toBeNull();
    expect(hidden.data).toHaveLength(0);
    const a = await action({ ...period, shopId: shopA });
    const b = await action({ ...period, shopId: shopB });
    const all = await action({ ...period, shopId: null });
    expect(a.ok && a.data.totalMinor).toBe(100);
    expect(b).toEqual({ ok: false, errorCode: 'not_found' });
    expect(all.ok && all.data.totalMinor).toBe(100);
    await login(ownerEmail);
    const owner = await action({ ...period, shopId: shopB });
    expect(owner.ok && owner.data.totalMinor).toBe(200);
    const ownerAll = await action({ ...period, shopId: null });
    expect(ownerAll.ok && ownerAll.data.totalMinor).toBe(300);
    const foreign = await user();
    await login(foreign.email);
    const foreignResult = await action({ ...period, shopId: shopB });
    expect(foreignResult).toEqual({ ok: false, errorCode: 'not_found' });
    const agent = await user();
    await pg.query('delete from public.merchant_account where owner_user_id = $1', [agent.id]);
    await pg.query(
      "insert into public.merchant_member (merchant_account_id, user_id, role) values ($1, $2, 'agent')",
      [tenant, agent.id],
    );
    await login(agent.email);
    expect(await action({ ...period, shopId: shopA })).toEqual({
      ok: false,
      errorCode: 'not_found',
    });
    h.session = createClient<Database>(url, anon, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    expect(await action({ ...period, shopId: shopA })).toEqual({
      ok: false,
      errorCode: 'not_found',
    });
  }, 30000);
});
