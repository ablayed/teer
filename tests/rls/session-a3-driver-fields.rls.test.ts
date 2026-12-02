import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ client: null as unknown, shop: '' }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => state.client }));
vi.mock('@/lib/workspace/store', () => ({ getRequestStoreId: async () => state.shop }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/email/team-invitation', () => ({ sendTeamInvitationEmail: async () => {} }));
vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
}));

const { createDriverAction, inviteMemberAction } = await import('@/lib/actions/team');
const { purchaseInAction } = await import('@/lib/actions/stock');
const { createManualOrderAction } = await import('@/lib/actions/orders');
const { recordSettlementAction } = await import('@/lib/actions/finance');
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anon = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const admin = createClient<Database>(url, key, options);
const ids: string[] = [];
const actors: { id: string; merchant: string; shop: string; email: string }[] = [];
const password = 'SyntheticDriver123!';

beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const email = `a3-driver-${crypto.randomUUID()}@example.com`;
    const user = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (user.error || !user.data.user) throw user.error ?? new Error('missing fixture user');
    const id = user.data.user.id;
    ids.push(id);
    const account = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', id)
      .single();
    if (account.error || !account.data)
      throw account.error ?? new Error('missing fixture merchant');
    const shop = await admin
      .from('shop')
      .select('id')
      .eq('merchant_account_id', account.data.id)
      .eq('is_default', true)
      .single();
    if (shop.error || !shop.data) throw shop.error ?? new Error('missing fixture shop');
    actors.push({ id, merchant: account.data.id, shop: shop.data.id, email });
  }
  const client = createClient<Database>(url, anon, options);
  expect(
    (await client.auth.signInWithPassword({ email: actors[0].email, password })).error,
  ).toBeNull();
  state.client = client;
  state.shop = actors[0].shop;
});

afterAll(async () => {
  for (const id of ids) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});

describe.skipIf(!key)('A3 — champs supplémentaires livreur', () => {
  it('la création ignore le marchand, la boutique, l’identifiant et les privilèges forgés', async () => {
    const forged = crypto.randomUUID();
    const input = {
      fullName: 'Livreur Synthétique',
      phone: '+221770000001',
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      role: 'owner',
      status: 'approved',
      amount_minor: 999999,
      created_by: actors[1].id,
      id: forged,
      is_admin: true,
      is_active: false,
      user_id: actors[1].id,
    };
    const result = await createDriverAction(input);
    expect(result?.data?.ok).toBe(true);
    if (!result?.data?.ok) throw new Error('driver creation failed');
    expect(result.data.driverId).not.toBe(forged);
    const row = await admin
      .from('driver')
      .select('id,merchant_account_id,user_id,is_active')
      .eq('id', result.data.driverId)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      user_id: null,
      is_active: true,
    });
    const links = await admin
      .from('driver_shop')
      .select('shop_id,merchant_account_id')
      .eq('driver_id', result.data.driverId);
    expect(links.error).toBeNull();
    expect(links.data).toEqual([
      { merchant_account_id: actors[0].merchant, shop_id: actors[0].shop },
    ]);
  });

  it('la réception de stock ignore le marchand, la boutique et l’auteur forgés', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Produit synthétique',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const forged = crypto.randomUUID();
    const input = {
      productId: product.data.id,
      qty: 3,
      unitCost: 200,
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: forged,
      role: 'owner',
      status: 'approved',
      amount_minor: 99999,
      is_admin: true,
    };
    const result = await purchaseInAction(input);
    expect(result?.data?.ok).toBe(true);
    const movement = await admin
      .from('stock_movement')
      .select('id,merchant_account_id,shop_id,created_by,qty,unit_cost')
      .eq('product_id', product.data.id)
      .single();
    expect(movement.error).toBeNull();
    expect(movement.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      created_by: actors[0].id,
      qty: 3,
      unit_cost: 200,
    });
    expect(movement.data?.id).not.toBe(forged);
  });

  it('la commande et son client ignorent les champs supplémentaires privilégiés', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Produit commande synthétique',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const forged = crypto.randomUUID();
    const input = {
      customerName: 'Client Synthétique',
      phone: '+221770000002',
      lines: [{ productId: product.data.id, quantity: 2, unitPrice: 125 }],
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      role: 'owner',
      status: 'delivered',
      total_amount: 999999,
      created_by: actors[1].id,
      id: forged,
      is_admin: true,
    };
    const result = await createManualOrderAction(input);
    expect(result?.data?.ok).toBe(true);
    if (!result?.data?.ok) throw new Error('order creation failed');
    const order = await admin
      .from('orders')
      .select('id,merchant_account_id,shop_id,total_amount,order_state,customer_id')
      .eq('id', result.data.orderId)
      .single();
    expect(order.error).toBeNull();
    expect(order.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      total_amount: 250,
      order_state: 'open',
    });
    expect(order.data?.id).not.toBe(forged);
    const customer = await admin
      .from('customer')
      .select('id,merchant_account_id,shop_id')
      .eq('id', order.data?.customer_id ?? '')
      .single();
    expect(customer.error).toBeNull();
    expect(customer.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
    });
  });

  it('le versement ignore les champs supplémentaires privilégiés', async () => {
    const driver = await admin
      .from('driver')
      .insert({
        merchant_account_id: actors[0].merchant,
        full_name: 'Livreur versement',
        phone: '+221770000003',
      })
      .select('id')
      .single();
    expect(driver.error).toBeNull();
    if (!driver.data) throw new Error('driver fixture missing');
    const order = await admin
      .from('orders')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        order_number: `a3-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        order_state: 'open',
        call_state: 'validated',
        delivery_state: 'delivered',
        cash_state: 'collected',
        assigned_driver_id: driver.data.id,
        payment_channel_at_delivery: 'ESPECES',
        cash_collectable_minor: 100,
      })
      .select('id')
      .single();
    expect(order.error).toBeNull();
    if (!order.data) throw new Error('order fixture missing');
    const forged = crypto.randomUUID();
    const input = {
      driverId: driver.data.id,
      amountReceivedMinor: 100,
      method: 'ESPECES' as const,
      clientRequestId: crypto.randomUUID(),
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: forged,
      role: 'owner',
      status: 'approved',
      amount_received_minor: 99999,
      is_admin: true,
    };
    const result = await recordSettlementAction(input);
    expect(result?.data?.ok).toBe(true);
    if (!result?.data?.ok) throw new Error('settlement creation failed');
    const row = await admin
      .from('cash_settlement')
      .select('id,merchant_account_id,created_by,driver_id,amount_received_minor')
      .eq('id', result.data.settlementId)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      created_by: actors[0].id,
      driver_id: driver.data.id,
      amount_received_minor: 100,
    });
    expect(row.data?.id).not.toBe(forged);
  });

  it('l’invitation de membre ignore les champs supplémentaires privilégiés', async () => {
    const address = `a3-invite-${crypto.randomUUID()}@example.com`;
    const forged = crypto.randomUUID();
    const input = {
      email: address,
      role: 'agent' as const,
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      status: 'accepted',
      created_by: actors[1].id,
      invited_by: actors[1].id,
      id: forged,
      amount_minor: 99999,
      is_admin: true,
    };
    const result = await inviteMemberAction(input);
    expect(result?.data?.ok).toBe(true);
    const row = await admin
      .from('invitation')
      .select('id,merchant_account_id,invited_by,role,status')
      .eq('email', address)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      invited_by: actors[0].id,
      role: 'agent',
      status: 'pending',
    });
    expect(row.data?.id).not.toBe(forged);
  });
});
