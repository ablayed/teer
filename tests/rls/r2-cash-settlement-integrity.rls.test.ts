import { randomUUID } from 'node:crypto';
import { createTestPostgresClient } from '@/tests/helpers/postgres-client';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// R2 (migration 0173) : les règlements cash ne peuvent référencer qu'un livreur, une
// commande ou un règlement du MÊME marchand. Portée marchand, jamais boutique : un
// livreur sert plusieurs boutiques (driver_shop) et un versement couvre des commandes
// de plusieurs boutiques — ce parcours doit rester possible et financièrement inchangé.

const url = process.env.SUPABASE_URL ?? '';
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', {
  auth: { persistSession: false },
});
const password = 'r2-local-fixture-only';
const identities: { id: string; merchant: string }[] = [];

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function tenant() {
  const email = `r2-${randomUUID()}@example.com`;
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

async function secondShop(t: Tenant): Promise<string> {
  return seed('shop', {
    merchant_account_id: t.merchant,
    shop_domain: `r2-${randomUUID().slice(0, 8)}.myshopify.com`,
    access_token_encrypted: 'test-token',
    scopes: 'read_orders',
  });
}

async function driver(t: Tenant): Promise<string> {
  return seed('driver', {
    merchant_account_id: t.merchant,
    full_name: 'Livreur R2',
    phone: '+221770000000',
    is_active: true,
  });
}

async function deliveredOrder(
  t: Tenant,
  shopId: string,
  driverId: string,
  collectable: number,
  fee: number,
  ageDays: number,
  orderState: 'open' | 'completed' = 'open',
): Promise<string> {
  const ts = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  return seed('orders', {
    merchant_account_id: t.merchant,
    shop_id: shopId,
    order_number: `R2-${randomUUID()}`,
    total_amount: collectable,
    currency: 'XOF',
    order_state: orderState,
    call_state: 'validated',
    delivery_state: 'delivered',
    cash_state: 'collected',
    assigned_driver_id: driverId,
    payment_channel_at_delivery: 'ESPECES',
    cash_collectable_minor: collectable,
    delivery_fee_minor: fee,
    created_at_shopify: ts,
    created_at: ts,
    updated_at: ts,
    cash_collected_at: ts,
  });
}

async function settlement(t: Tenant, driverId: string): Promise<string> {
  return seed('cash_settlement', {
    merchant_account_id: t.merchant,
    driver_id: driverId,
    amount_received_minor: 0,
    method: 'ESPECES',
    created_by: t.id,
    client_request_id: randomUUID(),
  });
}

// biome-ignore lint/suspicious/noExplicitAny: RPC non typé dans ce fichier de garde
type Rpc = (fn: string, args: Record<string, unknown>) => Promise<{ data: any; error: any }>;
function rpc(client: SupabaseClient): Rpc {
  return client.rpc.bind(client) as unknown as Rpc;
}

const FROZEN_READINGS = {
  before: {
    consolidation: [
      {
        expected_minor: 0,
        collected_minor: 20_000,
        delivery_fees_minor: 1_500,
        collected_delivery_fees_minor: 1_500,
        remitted_minor: 17_500,
        cash_on_hand_minor: 1_000,
        period_collected_minor: 0,
        period_delivery_fees_minor: 0,
        period_collected_delivery_fees_minor: 0,
        period_remitted_minor: 0,
      },
    ],
    outstanding: [['o3', 2_500]],
    aging: [{ bucket_lt1d: 0, bucket_1_3d: 0, bucket_gt3d: 2_500, outstanding_minor: 2_500 }],
    kpis: [
      {
        ca_livre: 20_000,
        delivered_orders_count: 3,
        cash_chez_livreurs: 1_000,
        encaisse: 17_500,
        a_encaisser: 1_000,
        taux_refus: 0,
      },
    ],
  },
  after: {
    consolidation: [
      {
        expected_minor: 0,
        collected_minor: 10_000,
        delivery_fees_minor: 1_500,
        collected_delivery_fees_minor: 500,
        remitted_minor: 10_000,
        cash_on_hand_minor: 0,
        period_collected_minor: 0,
        period_delivery_fees_minor: 0,
        period_collected_delivery_fees_minor: 0,
        period_remitted_minor: 0,
      },
    ],
    outstanding: [],
    aging: [],
    kpis: [
      {
        ca_livre: 10_000,
        delivered_orders_count: 2,
        cash_chez_livreurs: 0,
        encaisse: 7_500,
        a_encaisser: 0,
        taux_refus: 100 / 3,
      },
    ],
  },
};

describe('R2 relational integrity — cash settlements', () => {
  let a: Tenant;
  let b: Tenant;
  const drivers: string[] = [];
  const orders: string[] = [];
  const settlements: string[] = [];

  beforeAll(async () => {
    a = await tenant();
    b = await tenant();
    drivers.push(await driver(a), await driver(a), await driver(b));
    orders.push(
      await deliveredOrder(a, a.shop, drivers[0], 1000, 0, 1),
      await deliveredOrder(a, a.shop, drivers[0], 1000, 0, 1),
      await deliveredOrder(b, b.shop, drivers[2], 1000, 0, 1),
    );
    settlements.push(
      await settlement(a, drivers[0]),
      await settlement(a, drivers[0]),
      await settlement(b, drivers[2]),
    );
  }, 30_000);

  afterAll(async () => {
    for (const actor of identities) {
      // Les règlements bloquent (NO ACTION) la suppression du compte : on les retire
      // d'abord, leurs allocations et manquants suivent par cascade.
      const cash = await admin
        .from('cash_settlement')
        .delete()
        .eq('merchant_account_id', actor.merchant);
      if (cash.error) throw cash.error;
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
      const expected: Record<string, [string, string]> = {
        cash_settlement_driver_id_fkey: [
          'FOREIGN KEY (merchant_account_id, driver_id) REFERENCES driver(merchant_account_id, id)',
          'NO ACTION',
        ],
        settlement_allocation_order_id_fkey: [
          'FOREIGN KEY (merchant_account_id, order_id) REFERENCES orders(merchant_account_id, id)',
          'NO ACTION',
        ],
        settlement_allocation_settlement_id_fkey: [
          'FOREIGN KEY (merchant_account_id, settlement_id) REFERENCES cash_settlement(merchant_account_id, id)',
          'CASCADE',
        ],
        settlement_shortfall_driver_id_fkey: [
          'FOREIGN KEY (merchant_account_id, driver_id) REFERENCES driver(merchant_account_id, id)',
          'NO ACTION',
        ],
        settlement_shortfall_settlement_id_fkey: [
          'FOREIGN KEY (merchant_account_id, settlement_id) REFERENCES cash_settlement(merchant_account_id, id)',
          'CASCADE',
        ],
      };
      const constraints = await db.query(
        `select conname, pg_get_constraintdef(oid) as definition, confdeltype,
                convalidated, condeferrable, condeferred, confupdtype, confmatchtype
           from pg_constraint where connamespace = 'public'::regnamespace and conname = any($1::text[])`,
        [Object.keys(expected)],
      );
      expect(constraints.rowCount).toBe(5);
      for (const row of constraints.rows) {
        const [definition, onDelete] = expected[row.conname];
        expect(row).toMatchObject({
          convalidated: true,
          condeferrable: false,
          condeferred: false,
          confupdtype: 'a',
          confmatchtype: 's',
          confdeltype: onDelete === 'CASCADE' ? 'c' : 'a',
        });
        expect(row.definition).toBe(
          onDelete === 'CASCADE' ? `${definition} ON DELETE CASCADE` : definition,
        );
      }
      // Aucune colonne de boutique n'a été ajoutée aux tables financières.
      const shopColumns = await db.query(
        `select count(*)::int as n from information_schema.columns
          where table_schema = 'public' and column_name = 'shop_id'
            and table_name in ('cash_settlement', 'settlement_allocation', 'settlement_shortfall')`,
      );
      expect(shopColumns.rows[0].n).toBe(0);
    } finally {
      await db.end();
    }
  });

  const references = [
    ['cash_settlement', 'driver_id'],
    ['settlement_allocation', 'order_id'],
    ['settlement_allocation', 'settlement_id'],
    ['settlement_shortfall', 'driver_id'],
    ['settlement_shortfall', 'settlement_id'],
  ] as const;

  function payload(table: string, column: string) {
    const scope = { merchant_account_id: a.merchant };
    const rows: Record<string, Record<string, unknown>> = {
      cash_settlement: {
        ...scope,
        amount_received_minor: 0,
        method: 'ESPECES',
        created_by: a.id,
        client_request_id: randomUUID(),
      },
      settlement_allocation: {
        ...scope,
        settlement_id: settlements[0],
        order_id: orders[0],
        allocated_minor: 100,
      },
      settlement_shortfall: {
        ...scope,
        settlement_id: settlements[0],
        driver_id: drivers[0],
        expected_minor: 1000,
        received_minor: 0,
      },
    };
    const parents = column === 'driver_id' ? drivers : column === 'order_id' ? orders : settlements;
    // L'unicité (settlement_id, order_id) impose un couple distinct par insertion.
    const other = column === 'order_id' ? { settlement_id: settlements[1] } : {};
    return { row: { ...rows[table], ...other }, parents };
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
      const sameMerchant = await admin
        .from(table)
        .update({ [column]: parents[1] })
        .eq('id', id);
      expect(sameMerchant.error).toBeNull();
      const foreign = await admin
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

  it('rejects moving a child row to another merchant while keeping a foreign parent', async () => {
    const id = await seed('settlement_shortfall', {
      merchant_account_id: a.merchant,
      settlement_id: settlements[0],
      driver_id: drivers[0],
      expected_minor: 1000,
      received_minor: 0,
    });
    const moved = await admin
      .from('settlement_shortfall')
      .update({ merchant_account_id: b.merchant })
      .eq('id', id);
    expect(moved.error?.code).toBe('23503');
    const removed = await admin.from('settlement_shortfall').delete().eq('id', id);
    expect(removed.error).toBeNull();
  });

  it('keeps driver and order deletion blocked while referenced (NO ACTION)', async () => {
    const driverId = await driver(a);
    const orderId = await deliveredOrder(a, a.shop, driverId, 500, 0, 1);
    const settlementId = await settlement(a, driverId);
    await seed('settlement_allocation', {
      merchant_account_id: a.merchant,
      settlement_id: settlementId,
      order_id: orderId,
      allocated_minor: 500,
    });

    const orderDelete = await admin.from('orders').delete().eq('id', orderId);
    expect(orderDelete.error?.code).toBe('23503');
    const driverDelete = await admin.from('driver').delete().eq('id', driverId);
    expect(driverDelete.error?.code).toBe('23503');

    const cash = await admin.from('cash_settlement').delete().eq('id', settlementId);
    expect(cash.error).toBeNull();
    expect((await admin.from('orders').delete().eq('id', orderId)).error).toBeNull();
    expect((await admin.from('driver').delete().eq('id', driverId)).error).toBeNull();
  });

  it('cascades a settlement deletion to its allocations and shortfalls', async () => {
    const settlementId = await settlement(a, drivers[1]);
    const allocationId = await seed('settlement_allocation', {
      merchant_account_id: a.merchant,
      settlement_id: settlementId,
      order_id: orders[1],
      allocated_minor: 100,
    });
    const shortfallId = await seed('settlement_shortfall', {
      merchant_account_id: a.merchant,
      settlement_id: settlementId,
      driver_id: drivers[1],
      expected_minor: 1000,
      received_minor: 100,
    });
    const removed = await admin.from('cash_settlement').delete().eq('id', settlementId);
    expect(removed.error).toBeNull();
    const allocation = await admin
      .from('settlement_allocation')
      .select('id')
      .eq('id', allocationId);
    expect(allocation.data).toEqual([]);
    const shortfall = await admin.from('settlement_shortfall').select('id').eq('id', shortfallId);
    expect(shortfall.data).toEqual([]);
  });

  // Parcours réels, valeurs financières figées : ce test est exécuté à l'identique
  // avant (0172) et après (0173) la migration, et rend les mêmes montants.
  it('records one remittance across two shops, a shortfall, its write-off and a return reversal', async () => {
    const t = await tenant();
    const shopB = await secondShop(t);
    const d = await driver(t);
    const o1 = await deliveredOrder(t, t.shop, d, 10_000, 1_000, 5, 'completed');
    const o2 = await deliveredOrder(t, shopB, d, 6_000, 500, 4);
    const o3 = await deliveredOrder(t, t.shop, d, 4_000, 0, 3);
    const call = rpc(t.client);

    // 1. Un seul versement couvre deux commandes de deux boutiques du même marchand.
    const requestId = randomUUID();
    const first = await call('record_cash_settlement', {
      p_merchant: t.merchant,
      p_driver: d,
      p_amount_received_minor: 16_000,
      p_method: 'ESPECES',
      p_note: 'R2 multi-boutiques',
      p_client_request_id: requestId,
      p_allocations: [
        { order_id: o1, allocated_minor: 10_000 },
        { order_id: o2, allocated_minor: 6_000 },
      ],
      p_actor: t.id,
    });
    expect(first.error).toBeNull();
    expect(first.data).toMatchObject({
      ok: true,
      idempotent: false,
      allocatedMinor: 16_000,
      expectedMinor: 16_000,
      shortfallId: null,
      shortfallMinor: 0,
    });

    // 2. Idempotence : la même requête ne réécrit rien.
    const replay = await call('record_cash_settlement', {
      p_merchant: t.merchant,
      p_driver: d,
      p_amount_received_minor: 16_000,
      p_method: 'ESPECES',
      p_note: 'R2 multi-boutiques',
      p_client_request_id: requestId,
      p_allocations: [
        { order_id: o1, allocated_minor: 10_000 },
        { order_id: o2, allocated_minor: 6_000 },
      ],
      p_actor: t.id,
    });
    expect(replay.error).toBeNull();
    expect(replay.data).toMatchObject({
      idempotent: true,
      settlementId: first.data.settlementId,
      allocatedMinor: 16_000,
    });

    // 3. Versement automatique partiel : manquant reporté.
    const partial = await call('record_cash_settlement', {
      p_merchant: t.merchant,
      p_driver: d,
      p_amount_received_minor: 1_500,
      p_method: 'WAVE',
      p_note: null,
      p_client_request_id: randomUUID(),
      p_actor: t.id,
    });
    expect(partial.error).toBeNull();
    expect(partial.data).toMatchObject({
      allocatedMinor: 1_500,
      expectedMinor: 4_000,
      shortfallMinor: 2_500,
    });

    // 4. Consultation du rapprochement livreur avant régularisation.
    const labels = new Map([
      [o1, 'o1'],
      [o2, 'o2'],
      [o3, 'o3'],
    ]);
    const readings = async () => {
      const consolidation = await call('get_driver_cash_consolidation', {
        p_merchant_id: t.merchant,
      });
      const outstanding = await call('get_driver_cash_outstanding_orders', {
        p_merchant_id: t.merchant,
      });
      const aging = await call('cash_aging', { p_merchant: t.merchant });
      const kpis = await call('finance_kpis', {
        p_merchant: t.merchant,
        p_from: new Date(Date.now() - 30 * 86_400_000).toISOString(),
        p_to: new Date(Date.now() + 86_400_000).toISOString(),
      });
      for (const result of [consolidation, outstanding, aging, kpis]) {
        expect(result.error).toBeNull();
      }
      const strip = (row: Record<string, unknown>) => {
        const { driver_id: _id, driver_name: _name, ...rest } = row;
        return rest;
      };
      return {
        consolidation: (consolidation.data as Record<string, unknown>[]).map(strip),
        outstanding: (outstanding.data as { order_id: string; outstanding_minor: number }[]).map(
          (row) => [labels.get(row.order_id), row.outstanding_minor],
        ),
        aging: (aging.data as Record<string, unknown>[]).map(strip),
        kpis: kpis.data,
      };
    };
    const before = await readings();

    // 5. Régularisation du manquant (owner) : nouveau règlement à 0, allocation du reste.
    const shortfallId = partial.data.shortfallId as string;
    const writeOff = await call('write_off_shortfall', {
      p_merchant: t.merchant,
      p_shortfall_id: shortfallId,
      p_reason: 'R2 régularisation',
      p_actor: t.id,
    });
    expect(writeOff.error).toBeNull();
    expect(writeOff.data).toMatchObject({ ok: true, allocatedMinor: 2_500, remainingMinor: 0 });
    const resolved = await admin
      .from('settlement_shortfall')
      .select('resolution, expected_minor, received_minor, shortfall_minor, driver_id')
      .eq('id', shortfallId)
      .single();
    expect(resolved.data).toEqual({
      resolution: 'WRITTEN_OFF',
      expected_minor: 4_000,
      received_minor: 1_500,
      shortfall_minor: 2_500,
      driver_id: d,
    });

    // 6. Retour après remise : reprise négative légitime, sans effet sur le stock.
    const returned = await call('transition_order', {
      p_actor: t.id,
      p_order_id: o1,
      p_order_state: 'returned',
      p_delivery_state: 'returned',
      p_cash_state: 'not_due',
    });
    expect(returned.error).toBeNull();
    expect(returned.data).toBe('REFUSEE');

    const allocations = await admin
      .from('settlement_allocation')
      .select('order_id, allocated_minor')
      .eq('merchant_account_id', t.merchant);
    const byOrder = (id: string) =>
      (allocations.data ?? [])
        .filter((row) => row.order_id === id)
        .map((row) => row.allocated_minor)
        .sort((x, y) => x - y);
    expect(byOrder(o1)).toEqual([-10_000, 10_000]);
    expect(byOrder(o2)).toEqual([6_000]);
    expect(byOrder(o3)).toEqual([1_500, 2_500]);

    const cash = await admin
      .from('cash_settlement')
      .select('amount_received_minor, driver_id')
      .eq('merchant_account_id', t.merchant);
    expect((cash.data ?? []).map((row) => row.amount_received_minor).sort((x, y) => x - y)).toEqual(
      [-10_000, 0, 1_500, 16_000],
    );
    expect(new Set((cash.data ?? []).map((row) => row.driver_id))).toEqual(new Set([d]));

    const movements = await admin
      .from('stock_movement')
      .select('id')
      .eq('merchant_account_id', t.merchant);
    expect(movements.data).toEqual([]);

    // 7. Rapprochement final : soldes livreur et indicateurs financiers. Valeurs
    // relevées sur la base en 0172, avant la migration, et exigées identiques après.
    const after = await readings();
    expect({ before, after }).toEqual(FROZEN_READINGS);
  }, 30_000);
});
