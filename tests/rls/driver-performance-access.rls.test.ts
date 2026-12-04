import { randomUUID } from 'node:crypto';
import type { Database } from '@/lib/supabase/database.types';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestPostgresClient, createTestPostgresClient } from '../helpers/postgres-client';

const harness = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => harness.session,
}));
vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/actions/safe-action', () => ({
  requireRole: () => {
    const b = { metadata: () => b, inputSchema: () => b, action: (f: unknown) => f };
    return b;
  },
}));

type Client = SupabaseClient<Database>;
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anon = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const password = `test-${randomUUID()}`;
const users: string[] = [];
let admin: Client;
let pg: TestPostgresClient;
let action: typeof import('@/lib/actions/drivers').getDriverPerformance;
let tenant: string;
let shopA: string;
let shopB: string;
let driver: string;
const period = { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' };

async function user() {
  const email = `driver-perf-${randomUUID()}@example.com`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !data.user) throw error ?? new Error('user missing');
  users.push(data.user.id);
  return { id: data.user.id, email };
}
async function session(email: string) {
  const client = createClient<Database>(url, anon, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  harness.session = client;
  return client;
}
async function limited(role: 'manager' | 'owner' | 'agent') {
  const member = await user();
  await pg.query('delete from public.merchant_account where owner_user_id = $1', [member.id]);
  await pg.query(
    'insert into public.merchant_member (merchant_account_id, user_id, role) values ($1, $2, $3)',
    [tenant, member.id, role],
  );
  await pg.query('delete from public.shop_member where user_id = $1', [member.id]);
  await pg.query(
    'insert into public.shop_member (merchant_account_id, shop_id, user_id, role) values ($1, $2, $3, $4)',
    [tenant, shopA, member.id, role],
  );
  return member;
}

describe('getDriverPerformance — session et RLS réelles', () => {
  let owner: Awaited<ReturnType<typeof user>>;
  beforeAll(async () => {
    if (!url || !key || !anon) throw new Error('Local Supabase test credentials required');
    admin = createClient<Database>(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
      'SUPABASE_DB_URL',
      { connectionTimeoutMillis: 10000 },
    );
    await pg.connect();
    owner = await user();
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
        shop_domain: `perf-${randomUUID()}.internal`,
        store_kind: 'manual',
        is_default: false,
      })
      .select('id')
      .single();
    if (!first.data || !second.data) throw first.error ?? second.error ?? new Error('shop missing');
    shopA = first.data.id;
    shopB = second.data.id;
    const courier = await admin
      .from('driver')
      .insert({
        merchant_account_id: tenant,
        full_name: 'Synthetic',
        phone: '+221770000000',
        is_active: true,
      })
      .select('id')
      .single();
    if (!courier.data) throw courier.error ?? new Error('driver missing');
    driver = courier.data.id;
    for (const [shop, amount] of [
      [shopA, 100],
      [shopB, 200],
    ] as const) {
      const { error } = await admin.from('orders').insert({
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
        assigned_driver_id: driver,
        payment_channel_at_delivery: 'ESPECES',
        cash_collectable_minor: amount,
        created_at: '2026-01-10T00:00:00Z',
      });
      if (error) throw error;
    }
    action = (await import('@/lib/actions/drivers')).getDriverPerformance;
  }, 120000);
  afterAll(async () => {
    await pg?.end();
    await Promise.all(users.map((id) => admin.auth.admin.deleteUser(id)));
  });
  it.each(['manager', 'owner'] as const)(
    '%s limité : seule sa boutique contribue',
    async (role) => {
      const member = await limited(role);
      const client = await session(member.email);
      const hidden = await client.from('orders').select('id').eq('shop_id', shopB);
      expect(hidden.error).toBeNull();
      expect(hidden.data).toHaveLength(0);
      expect(await action(driver, period)).toEqual({
        ok: true,
        performance: {
          deliveredCount: 1,
          cancelledCount: 0,
          decidedCount: 1,
          successRate: 1,
          collectedNetMinor: 100,
        },
      });
    },
  );
  it('owner des deux boutiques : consolidation inchangée', async () => {
    await session(owner.email);
    expect(await action(driver, period)).toEqual({
      ok: true,
      performance: {
        deliveredCount: 2,
        cancelledCount: 0,
        decidedCount: 2,
        successRate: 1,
        collectedNetMinor: 300,
      },
    });
  });
  it('refuse agent et utilisateur sans session', async () => {
    const member = await limited('agent');
    await session(member.email);
    expect((await action(driver, period)).ok).toBe(false);
    harness.session = createClient<Database>(url, anon, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    expect((await action(driver, period)).ok).toBe(false);
  });
});
