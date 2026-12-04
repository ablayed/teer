import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: true,
  role: 'manager',
  stores: [] as string[],
  orders: [] as Record<string, unknown>[],
  adminTables: [] as string[],
}));
vi.mock('@/lib/actions/safe-action', () => ({
  requireRole: () => {
    const b = { metadata: () => b, inputSchema: () => b, action: (f: unknown) => f };
    return b;
  },
}));
vi.mock('@/lib/env', () => ({
  env: { NEXT_PUBLIC_SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: 'synthetic' },
}));
vi.mock('@/lib/supabase/protected-client', () => ({
  createProtectedSupabaseClient: () => ({
    from: (table: string) => {
      h.adminTables.push(table);
      if (table !== 'merchant_member') throw new Error('privileged data read');
      const b = {
        select: () => b,
        eq: () => b,
        limit: () => b,
        maybeSingle: async () => ({ data: { merchant_account_id: 'tenant', role: h.role } }),
      };
      return b;
    },
  }),
}));
vi.mock('@/lib/workspace/store', () => ({
  getRequestStoreId: vi.fn(),
  getWorkspaceStores: async () => h.stores.map((id) => ({ id, merchantAccountId: 'tenant' })),
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user ? { id: 'user' } : null } }) },
    from: (table: string) => {
      if (table !== 'orders') throw new Error('unexpected table');
      let rows = h.orders;
      const b = {
        select: () => b,
        eq: (key: string, value: unknown) => {
          rows = rows.filter((r) => r[key] === value);
          return b;
        },
        in: (key: string, values: string[]) => {
          rows = rows.filter((r) => values.includes(String(r[key])));
          return b;
        },
        gte: (key: string, value: string) => {
          rows = rows.filter((r) => String(r[key]) >= value);
          return b;
        },
        lt: async (key: string, value: string) => ({
          data: rows.filter((r) => String(r[key]) < value),
          error: null,
        }),
      };
      return b;
    },
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { getDriverPerformance } from '@/lib/actions/drivers';

const period = { from: '2026-01-01', to: '2026-02-01' };
beforeEach(() => {
  h.user = true;
  h.role = 'manager';
  h.stores = ['a'];
  h.adminTables = [];
  h.orders = ['a', 'b'].map((shop_id) => ({
    shop_id,
    merchant_account_id: 'tenant',
    assigned_driver_id: 'driver',
    created_at: '2026-01-10',
    cod_status: 'LIVREE',
    cash_state: 'collected',
    cash_collectable_minor: 100,
    payment_channel_at_delivery: 'cash',
    total_amount: 100,
  }));
});
describe('getDriverPerformance access', () => {
  it('limits a restricted manager to accessible shops and never reads orders as admin', async () => {
    const result = await getDriverPerformance('driver', period);
    expect(result.ok && result.performance.deliveredCount).toBe(1);
    expect(h.adminTables).toEqual(['merchant_member']);
  });
  it('preserves consolidation for an owner with both shops', async () => {
    h.role = 'owner';
    h.stores = ['a', 'b'];
    const result = await getDriverPerformance('driver', period);
    expect(result.ok && result.performance.deliveredCount).toBe(2);
  });
  it('does not grant owners implicit access to unlisted shops', async () => {
    h.role = 'owner';
    h.stores = ['a'];
    const result = await getDriverPerformance('driver', period);
    expect(result.ok && result.performance.deliveredCount).toBe(1);
  });
  it('returns an empty result with no accessible shops', async () => {
    h.stores = [];
    const result = await getDriverPerformance('driver', period);
    expect(result.ok && result.performance.deliveredCount).toBe(0);
  });
  it('refuses agents and anonymous users', async () => {
    h.role = 'agent';
    expect((await getDriverPerformance('driver', period)).ok).toBe(false);
    h.user = false;
    expect((await getDriverPerformance('driver', period)).ok).toBe(false);
  });
});
