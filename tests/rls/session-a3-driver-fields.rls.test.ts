import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ client: null as unknown, shop: '' }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => state.client,
}));
vi.mock('@/lib/workspace/store', () => ({
  getRequestStoreId: async () => state.shop,
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/email/team-invitation', () => ({
  sendTeamInvitationEmail: async () => {},
}));
vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
}));

const {
  createDriverAction,
  updateDriverAction,
  removeDriverAction,
  inviteMemberAction,
  resendInviteAction,
  revokeInviteAction,
  changeRoleAction,
  removeMemberAction,
} = await import('@/lib/actions/team');
const {
  purchaseInAction,
  manualAdjustmentAction,
  setLowStockThresholdAction,
  courierReturnAction,
  backfillOrderLinesAction,
} = await import('@/lib/actions/stock');
const { setDriverStockAction } = await import('@/lib/actions/drivers');
const { upsertOrderDeliveryAddressAction } = await import('@/lib/actions/address');
const { acceptPendingInvitationAction } = await import('@/lib/actions/invitations');
const { createProductAction, updateProductUnitCostAction, saveBundleConfigurationAction } =
  await import('@/lib/actions/products');
const {
  createManualOrderAction,
  setOrderNoteAction,
  updateOrderAmountsAction,
  logCallAction,
  replaceOrderCartAction,
  reduceOrderCartPostAssignmentAction,
  transitionOrderStatusAction,
  updateCodStatusAction,
  reassignOrderDriverAction,
  commitCsvOrderImportAction,
} = await import('@/lib/actions/orders');
const { recordSettlementAction, writeOffShortfallAction } = await import('@/lib/actions/finance');
const {
  createPurchaseLotAction,
  addPurchaseLotLineAction,
  removePurchaseLotLineAction,
  markLotInTransitAction,
  receiveLotAction,
  setPurchaseLotLineWeightAction,
  setPurchaseLotAllocationMethodAction,
  correctPurchaseLotTransportAction,
  createProductAdSpendAction,
} = await import('@/lib/actions/purchases');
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
    const user = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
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
    if (!row.data) throw new Error('invitation fixture missing');
    const resent = await resendInviteAction({
      invitationId: row.data.id,
      ...input,
    });
    expect(resent?.data?.ok).toBe(true);
    const revoked = await revokeInviteAction({
      invitationId: row.data.id,
      ...input,
    });
    expect(revoked?.data?.ok).toBe(true);
    const final = await admin
      .from('invitation')
      .select('id,merchant_account_id,invited_by,role,status')
      .eq('id', row.data.id)
      .single();
    expect(final.error).toBeNull();
    expect(final.data).toEqual({
      id: row.data.id,
      merchant_account_id: actors[0].merchant,
      invited_by: actors[0].id,
      role: 'agent',
      status: 'revoked',
    });
  });

  it('modifier puis supprimer un livreur ne prend pas en compte les champs forgés', async () => {
    const created = await admin
      .from('driver')
      .insert({
        merchant_account_id: actors[0].merchant,
        full_name: 'Livreur initial',
        phone: '+221770000004',
      })
      .select('id')
      .single();
    expect(created.error).toBeNull();
    if (!created.data) throw new Error('driver fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      user_id: actors[1].id,
      role: 'owner',
      status: 'approved',
      is_admin: true,
      created_by: actors[1].id,
      amount_minor: 999999,
    };
    const changed = await updateDriverAction({
      driverId: created.data.id,
      fullName: 'Livreur modifié',
      phone: '+221770000005',
      ...extra,
    });
    expect(changed?.data?.ok).toBe(true);
    const row = await admin
      .from('driver')
      .select('merchant_account_id,user_id,full_name,is_active')
      .eq('id', created.data.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      user_id: null,
      full_name: 'Livreur modifié',
      is_active: true,
    });
    const removed = await removeDriverAction({
      driverId: created.data.id,
      ...extra,
    });
    expect(removed?.data?.ok).toBe(true);
    const remaining = await admin.from('driver').select('id').eq('id', created.data.id);
    expect(remaining.error).toBeNull();
    expect(remaining.data).toEqual([]);
  });

  it('ajustement et seuil de stock ignorent les champs supplémentaires', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Stock supplémentaire',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'approved',
      is_admin: true,
      unit_cost: 999999,
    };
    const moved = await manualAdjustmentAction({
      productId: product.data.id,
      qty: 4,
      ...extra,
    });
    expect(moved?.data?.ok).toBe(true);
    const threshold = await setLowStockThresholdAction({
      productId: product.data.id,
      threshold: 2,
      ...extra,
    });
    expect(threshold?.data?.ok).toBe(true);
    const stock = await admin
      .from('product_stock')
      .select('merchant_account_id,shop_id,qty_on_hand,low_stock_threshold')
      .eq('product_id', product.data.id)
      .single();
    expect(stock.error).toBeNull();
    expect(stock.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      qty_on_hand: 4,
      low_stock_threshold: 2,
    });
    const movement = await admin
      .from('stock_movement')
      .select('id,created_by,merchant_account_id,shop_id,qty')
      .eq('product_id', product.data.id)
      .single();
    expect(movement.error).toBeNull();
    expect(movement.data).toMatchObject({
      created_by: actors[0].id,
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      qty: 4,
    });
    expect(movement.data?.id).not.toBe(extra.id);
  });

  it('note et montants de commande ignorent les champs supplémentaires', async () => {
    const created = await admin
      .from('orders')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        order_number: `a3-update-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        order_state: 'open',
        call_state: 'to_call',
        delivery_state: 'unassigned',
        cash_state: 'not_due',
      })
      .select('id')
      .single();
    expect(created.error).toBeNull();
    if (!created.data) throw new Error('order fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'delivered',
      order_state: 'completed',
      total_amount: 999999,
      is_admin: true,
    };
    const note = await setOrderNoteAction({
      orderId: created.data.id,
      note: 'Note synthétique',
      ...extra,
    });
    expect(note?.data?.ok).toBe(true);
    const amounts = await updateOrderAmountsAction({
      orderId: created.data.id,
      totalAmount: 250,
      deliveryFeeMinor: 10,
      ...extra,
    });
    expect(amounts?.data?.ok).toBe(true);
    const row = await admin
      .from('orders')
      .select('merchant_account_id,shop_id,order_state,total_amount,delivery_fee_minor,note')
      .eq('id', created.data.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      order_state: 'open',
      total_amount: 250,
      delivery_fee_minor: 10,
      note: 'Note synthétique',
    });
  });

  it('agent et manager limités à une boutique ne peuvent pas forger l’autre boutique du même marchand', async () => {
    const secondShop = await admin
      .from('shop')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_domain: `a3-${crypto.randomUUID()}.internal`,
        access_token_encrypted: 'enc',
        scopes: 'read_orders',
      })
      .select('id')
      .single();
    expect(secondShop.error).toBeNull();
    if (!secondShop.data) throw new Error('second shop fixture missing');
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Produit boutique autorisée',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const previous = state.client;
    try {
      for (const role of ['agent', 'manager'] as const) {
        const email = `a3-scope-${role}-${crypto.randomUUID()}@example.com`;
        const user = await admin.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
        });
        expect(user.error).toBeNull();
        if (!user.data.user) throw new Error('member fixture missing');
        ids.push(user.data.user.id);
        expect(
          (await admin.from('merchant_account').delete().eq('owner_user_id', user.data.user.id))
            .error,
        ).toBeNull();
        expect(
          (
            await admin.from('merchant_member').insert({
              merchant_account_id: actors[0].merchant,
              user_id: user.data.user.id,
              role,
            })
          ).error,
        ).toBeNull();
        expect(
          (
            await admin
              .from('shop_member')
              .delete()
              .eq('user_id', user.data.user.id)
              .eq('shop_id', secondShop.data.id)
          ).error,
        ).toBeNull();
        const client = createClient<Database>(url, anon, options);
        expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
        state.client = client;
        const extra = {
          shop_id: secondShop.data.id,
          merchant_account_id: actors[1].merchant,
          created_by: actors[1].id,
          role: 'owner',
          status: 'delivered',
          total_amount: 999999,
          is_admin: true,
        };
        const allowed = await createManualOrderAction({
          customerName: 'Client autorisé',
          phone: role === 'agent' ? '+221770000021' : '+221770000022',
          lines: [{ productId: product.data.id, quantity: 1, unitPrice: 100 }],
          ...extra,
        });
        expect(allowed?.data?.ok).toBe(true);
        if (!allowed?.data?.ok) throw new Error('positive scoped order missing');
        const row = await admin
          .from('orders')
          .select('merchant_account_id,shop_id,total_amount')
          .eq('id', allowed.data.orderId)
          .single();
        expect(row.error).toBeNull();
        expect(row.data).toEqual({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          total_amount: 100,
        });
        const denied = await createManualOrderAction({
          customerName: 'Client interdit',
          phone: role === 'agent' ? '+221770000023' : '+221770000024',
          shopId: secondShop.data.id,
          lines: [{ productId: product.data.id, quantity: 1, unitPrice: 100 }],
          ...extra,
        });
        expect(denied?.data?.ok).toBe(false);
        const cross = await admin.from('orders').select('id').eq('shop_id', secondShop.data.id);
        expect(cross.error).toBeNull();
        expect(cross.data).toEqual([]);
      }
    } finally {
      state.client = previous;
    }
  });

  it('l’acceptation par identifiant ignore les champs de rôle et de marchand supplémentaires', async () => {
    const email = `a3-accept-${crypto.randomUUID()}@example.com`;
    const invitation = await inviteMemberAction({ email, role: 'agent' });
    expect(invitation?.data?.ok).toBe(true);
    const row = await admin
      .from('invitation')
      .select('id')
      .eq('merchant_account_id', actors[0].merchant)
      .eq('email', email)
      .single();
    expect(row.error).toBeNull();
    if (!row.data) throw new Error('invitation fixture missing');
    const user = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(user.error).toBeNull();
    if (!user.data.user) throw new Error('invitee fixture missing');
    ids.push(user.data.user.id);
    const client = createClient<Database>(url, anon, options);
    expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
    const previous = state.client;
    try {
      state.client = client;
      const input = {
        invitationId: row.data.id,
        merchant_account_id: actors[1].merchant,
        shop_id: actors[1].shop,
        created_by: actors[1].id,
        id: crypto.randomUUID(),
        role: 'owner',
        status: 'accepted',
        is_admin: true,
        amount_minor: 999999,
      };
      const accepted = await acceptPendingInvitationAction(input);
      expect(accepted?.data).toEqual({ ok: true, role: 'agent' });
      const membership = await admin
        .from('merchant_member')
        .select('merchant_account_id,user_id,role')
        .eq('user_id', user.data.user.id)
        .single();
      expect(membership.error).toBeNull();
      expect(membership.data).toEqual({
        merchant_account_id: actors[0].merchant,
        user_id: user.data.user.id,
        role: 'agent',
      });
    } finally {
      state.client = previous;
    }
  });

  it('les adresses de commande et client ignorent les champs supplémentaires', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Produit adresse',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const order = await createManualOrderAction({
      customerName: 'Client adresse',
      phone: '+221770000025',
      lines: [{ productId: product.data.id, quantity: 1, unitPrice: 100 }],
    });
    expect(order?.data?.ok).toBe(true);
    if (!order?.data?.ok) throw new Error('order fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      customer_id: actors[1].id,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'approved',
      is_admin: true,
      amount_minor: 999999,
    };
    const result = await upsertOrderDeliveryAddressAction({
      orderId: order.data.orderId,
      quartierCommune: 'Quartier synthétique',
      ville: 'Dakar',
      telephonePrincipal: '771234567',
      ...extra,
    });
    expect(result?.data?.ok).toBe(true);
    const persisted = await admin
      .from('orders')
      .select('customer_id')
      .eq('id', order.data.orderId)
      .single();
    expect(persisted.error).toBeNull();
    if (!persisted.data?.customer_id) throw new Error('customer fixture missing');
    const addresses = await admin
      .from('delivery_address')
      .select('id,merchant_account_id,shop_id,customer_id,order_id')
      .eq('customer_id', persisted.data.customer_id);
    expect(addresses.error).toBeNull();
    expect(addresses.data).toHaveLength(2);
    for (const address of addresses.data ?? []) {
      expect(address).toMatchObject({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        customer_id: persisted.data.customer_id,
      });
      expect(address.id).not.toBe(extra.id);
    }
    expect(addresses.data?.map((address) => address.order_id)).toEqual(
      expect.arrayContaining([order.data.orderId, null]),
    );
  });

  it('les mutations d’arrivage ignorent les champs supplémentaires et préservent le bon marchand', async () => {
    const products = await admin
      .from('product')
      .insert([
        {
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          title: 'Arrivage 1',
        },
        {
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          title: 'Arrivage 2',
        },
      ])
      .select('id,title');
    expect(products.error).toBeNull();
    if (!products.data || products.data.length !== 2) throw new Error('product fixtures missing');
    const p1 = products.data.find((p) => p.title === 'Arrivage 1');
    const p2 = products.data.find((p) => p.title === 'Arrivage 2');
    if (!p1 || !p2) throw new Error('product fixtures missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'received',
      is_admin: true,
      transport_total: 999999,
    };
    const created = await createPurchaseLotAction({
      supplierName: 'Fournisseur synthétique',
      orderedAt: '2026-01-01',
      estimatedLeadTimeDays: 1,
      transportTotal: 20,
      lines: [{ productId: p1.id, qty: 2, purchasePriceTotal: 200, ...extra }],
      ...extra,
    });
    expect(created?.data?.ok).toBe(true);
    if (!created?.data?.ok) throw new Error('lot creation failed');
    const lotId = created.data.lotId;
    const added = await addPurchaseLotLineAction({
      lotId,
      productId: p2.id,
      qty: 1,
      purchasePriceTotal: 50,
      ...extra,
    });
    expect(added?.data?.ok).toBe(true);
    const lines = await admin
      .from('purchase_lot_line')
      .select('id,merchant_account_id,shop_id,product_id,qty,purchase_price_total')
      .eq('purchase_lot_id', lotId);
    expect(lines.error).toBeNull();
    expect(lines.data).toHaveLength(2);
    for (const line of lines.data ?? []) {
      expect(line).toMatchObject({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
      });
      expect(line.id).not.toBe(extra.id);
    }
    const p2line = lines.data?.find((line) => line.product_id === p2.id);
    if (!p2line) throw new Error('second lot line missing');
    expect(
      (
        await removePurchaseLotLineAction({
          lotId,
          lineId: p2line.id,
          ...extra,
        })
      )?.data?.ok,
    ).toBe(true);
    const p1line = lines.data?.find((line) => line.product_id === p1.id);
    if (!p1line) throw new Error('first lot line missing');
    expect(
      (
        await setPurchaseLotLineWeightAction({
          lotId,
          lineId: p1line.id,
          weightGrams: 100,
          ...extra,
        })
      )?.data?.ok,
    ).toBe(true);
    expect(
      (
        await setPurchaseLotAllocationMethodAction({
          lotId,
          method: 'weight',
          ...extra,
        })
      )?.data?.ok,
    ).toBe(true);
    const weight = await admin
      .from('purchase_lot_line')
      .select('merchant_account_id,shop_id,weight_grams')
      .eq('id', p1line.id)
      .single();
    expect(weight.error).toBeNull();
    expect(weight.data).toEqual({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      weight_grams: 100,
    });
    expect((await markLotInTransitAction({ lotId, ...extra }))?.data?.ok).toBe(true);
    const transit = await admin
      .from('purchase_lot')
      .select('id,merchant_account_id,shop_id,status,transport_total')
      .eq('id', lotId)
      .single();
    expect(transit.error).toBeNull();
    expect(transit.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      status: 'in_transit',
      transport_total: 20,
    });
    expect(transit.data?.id).not.toBe(extra.id);
    expect((await receiveLotAction({ lotId, ...extra }))?.data?.ok).toBe(true);
    const received = await admin
      .from('purchase_lot')
      .select('merchant_account_id,shop_id,status,transport_total')
      .eq('id', lotId)
      .single();
    expect(received.error).toBeNull();
    expect(received.data).toEqual({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      status: 'received',
      transport_total: 20,
    });
    const stock = await admin
      .from('stock_movement')
      .select('merchant_account_id,shop_id,created_by,qty')
      .eq('product_id', p1.id)
      .eq('movement_type', 'purchase_in');
    expect(stock.error).toBeNull();
    expect(stock.data).toEqual([
      {
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        created_by: actors[0].id,
        qty: 2,
      },
    ]);
    expect(
      (
        await correctPurchaseLotTransportAction({
          lotId,
          newTransportTotal: 30,
          ...extra,
        })
      )?.data?.ok,
    ).toBe(true);
    const corrected = await admin
      .from('purchase_lot')
      .select('merchant_account_id,shop_id,transport_total,allocation_method')
      .eq('id', lotId)
      .single();
    expect(corrected.error).toBeNull();
    expect(corrected.data).toEqual({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      transport_total: 30,
      allocation_method: 'weight',
    });
    const requestId = crypto.randomUUID();
    expect(
      (
        await createProductAdSpendAction({
          productId: p1.id,
          purchaseLotId: lotId,
          amountMinor: 50,
          spentAt: '2026-01-01',
          clientRequestId: requestId,
          ...extra,
        })
      )?.data?.ok,
    ).toBe(true);
    const spend = await admin
      .from('product_ad_spend')
      .select('merchant_account_id,shop_id,created_by,amount_minor')
      .eq('external_ref', requestId)
      .single();
    expect(spend.error).toBeNull();
    expect(spend.data).toEqual({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      created_by: actors[0].id,
      amount_minor: 50,
    });
  });

  it('la composition de bundle ignore les champs supplémentaires et les valeurs imbriquées', async () => {
    const products = await admin
      .from('product')
      .insert([
        {
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          title: 'Bundle A3',
        },
        {
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          title: 'Composant A3',
        },
      ])
      .select('id,title');
    expect(products.error).toBeNull();
    if (!products.data || products.data.length !== 2) throw new Error('product fixtures missing');
    const bundle = products.data.find((p) => p.title === 'Bundle A3');
    const component = products.data.find((p) => p.title === 'Composant A3');
    if (!bundle || !component) throw new Error('bundle fixtures missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'approved',
      is_admin: true,
      amount_minor: 999999,
    };
    const result = await saveBundleConfigurationAction({
      productId: bundle.id,
      isBundle: true,
      components: [{ componentProductId: component.id, quantity: 2, ...extra }],
      ...extra,
    });
    expect(result?.data?.ok).toBe(true);
    const row = await admin
      .from('product_bundle_component')
      .select('merchant_account_id,shop_id,bundle_product_id,component_product_id,quantity')
      .eq('bundle_product_id', bundle.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toEqual({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      bundle_product_id: bundle.id,
      component_product_id: component.id,
      quantity: 2,
    });
  });

  it('la création de produit et la modification de coût ignorent les champs supplémentaires', async () => {
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'approved',
      is_admin: true,
      unit_cost: 999999,
    };
    const created = await createProductAction({
      title: 'Produit A3',
      sku: `a3-${crypto.randomUUID()}`,
      unitCost: 100,
      ...extra,
    });
    expect(created?.data?.ok).toBe(true);
    if (!created?.data?.ok) throw new Error('product creation failed');
    const changed = await updateProductUnitCostAction({
      productId: created.data.product.id,
      unitCost: 200,
      ...extra,
    });
    expect(changed?.data?.ok).toBe(true);
    const row = await admin
      .from('product')
      .select('id,merchant_account_id,shop_id,unit_cost')
      .eq('id', created.data.product.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      unit_cost: 200,
    });
    expect(row.data?.id).not.toBe(extra.id);
  });

  it('la clôture d’écart ignore les champs supplémentaires privilégiés', async () => {
    const driver = await admin
      .from('driver')
      .insert({
        merchant_account_id: actors[0].merchant,
        full_name: 'Livreur écart',
        phone: '+221770000019',
      })
      .select('id')
      .single();
    expect(driver.error).toBeNull();
    if (!driver.data) throw new Error('driver fixture missing');
    const settlement = await admin
      .from('cash_settlement')
      .insert({
        merchant_account_id: actors[0].merchant,
        driver_id: driver.data.id,
        amount_received_minor: 50,
        method: 'ESPECES',
        client_request_id: crypto.randomUUID(),
        created_by: actors[0].id,
      })
      .select('id')
      .single();
    expect(settlement.error).toBeNull();
    if (!settlement.data) throw new Error('settlement fixture missing');
    const shortfall = await admin
      .from('settlement_shortfall')
      .insert({
        merchant_account_id: actors[0].merchant,
        driver_id: driver.data.id,
        settlement_id: settlement.data.id,
        expected_minor: 100,
        received_minor: 50,
        resolution: 'ROLLED_FORWARD',
      })
      .select('id')
      .single();
    expect(shortfall.error).toBeNull();
    if (!shortfall.data) throw new Error('shortfall fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'approved',
      is_admin: true,
      amount_minor: 999999,
    };
    const result = await writeOffShortfallAction({
      shortfallId: shortfall.data.id,
      reason: 'Écart synthétique',
      ...extra,
    });
    expect(result?.data?.ok).toBe(true);
    const row = await admin
      .from('settlement_shortfall')
      .select('id,merchant_account_id,driver_id,resolution,reason,expected_minor,received_minor')
      .eq('id', shortfall.data.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      id: shortfall.data.id,
      merchant_account_id: actors[0].merchant,
      driver_id: driver.data.id,
      resolution: 'WRITTEN_OFF',
      reason: 'Écart synthétique',
      expected_minor: 100,
      received_minor: 50,
    });
  });

  it('l’import CSV ignore les champs privilégiés du corps et les colonnes supplémentaires', async () => {
    const orderKey = `a3-csv-${crypto.randomUUID()}`;
    const forged = crypto.randomUUID();
    const csvText = `order_key,title,quantity,unit_amount,customer_name,phone,currency,merchant_account_id,shop_id,role,status,created_by,id,is_admin,total_amount\n${orderKey},Article synthétique,2,100,Client CSV,771234567,XOF,${actors[1].merchant},${actors[1].shop},owner,delivered,${actors[1].id},${forged},true,999999`;
    const input = {
      csvText,
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: forged,
      role: 'owner',
      status: 'delivered',
      is_admin: true,
      total_amount: 999999,
    };
    const result = await commitCsvOrderImportAction(input);
    expect(result?.data?.ok).toBe(true);
    if (!result?.data?.ok) throw new Error('CSV import failed');
    expect(result.data.results).toContainEqual({ orderKey, status: 'invalid' });
    const rejected = await admin.from('orders').select('id').eq('order_number', orderKey);
    expect(rejected.error).toBeNull();
    expect(rejected.data).toEqual([]);
    const accepted = await commitCsvOrderImportAction({
      ...input,
      csvText: csvText.replace(/999999$/, '200'),
    });
    expect(accepted?.data?.ok).toBe(true);
    if (!accepted?.data?.ok) throw new Error('valid CSV import failed');
    expect(accepted.data.results).toContainEqual({
      orderKey,
      status: 'imported',
    });
    const order = await admin
      .from('orders')
      .select('id,merchant_account_id,shop_id,total_amount,order_state')
      .eq('order_number', orderKey)
      .single();
    expect(order.error).toBeNull();
    expect(order.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      total_amount: 200,
      order_state: 'open',
    });
    expect(order.data?.id).not.toBe(forged);
  });

  it('le rattrapage des lignes reste borné au marchand malgré les champs supplémentaires', async () => {
    const orders = [];
    for (const actor of actors) {
      const order = await admin
        .from('orders')
        .insert({
          merchant_account_id: actor.merchant,
          shop_id: actor.shop,
          order_number: `a3-backfill-${crypto.randomUUID()}`,
          total_amount: 100,
          currency: 'XOF',
          order_state: 'open',
          call_state: 'to_call',
          delivery_state: 'unassigned',
          cash_state: 'not_due',
          items_summary: [{ title: 'Article synthétique', quantity: 1, price: 100 }],
        })
        .select('id')
        .single();
      expect(order.error).toBeNull();
      if (!order.data) throw new Error('order fixture missing');
      orders.push(order.data.id);
    }
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'delivered',
      is_admin: true,
      amount_minor: 999999,
    };
    const result = await backfillOrderLinesAction(extra);
    expect(result?.data?.ok).toBe(true);
    const own = await admin
      .from('order_line')
      .select('merchant_account_id,shop_id,order_id')
      .eq('order_id', orders[0]);
    expect(own.error).toBeNull();
    expect(own.data).toEqual([
      {
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        order_id: orders[0],
      },
    ]);
    const foreign = await admin.from('order_line').select('id').eq('order_id', orders[1]);
    expect(foreign.error).toBeNull();
    expect(foreign.data).toEqual([]);
  });

  it('la réaffectation ignore les champs supplémentaires privilégiés', async () => {
    const driver = await admin
      .from('driver')
      .insert({
        merchant_account_id: actors[0].merchant,
        full_name: 'Livreur réaffecté',
        phone: '+221770000018',
      })
      .select('id')
      .single();
    expect(driver.error).toBeNull();
    if (!driver.data) throw new Error('driver fixture missing');
    expect(
      (
        await admin.from('driver_shop').insert({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          driver_id: driver.data.id,
        })
      ).error,
    ).toBeNull();
    const order = await admin
      .from('orders')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        order_number: `a3-reassign-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        order_state: 'open',
        call_state: 'validated',
        delivery_state: 'scheduled',
        cash_state: 'expected',
      })
      .select('id')
      .single();
    expect(order.error).toBeNull();
    if (!order.data) throw new Error('order fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      actor_user_id: actors[1].id,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'delivered',
      total_amount: 999999,
      is_admin: true,
    };
    const result = await reassignOrderDriverAction({
      orderId: order.data.id,
      newDriverId: driver.data.id,
      ...extra,
    });
    expect(result?.data?.ok).toBe(true);
    const persisted = await admin
      .from('orders')
      .select('id,merchant_account_id,shop_id,total_amount,delivery_state,assigned_driver_id')
      .eq('id', order.data.id)
      .single();
    expect(persisted.error).toBeNull();
    expect(persisted.data).toMatchObject({
      id: order.data.id,
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      total_amount: 100,
      delivery_state: 'scheduled',
      assigned_driver_id: driver.data.id,
    });
    const transitions = await admin
      .from('order_state_transition')
      .select('actor_user_id')
      .eq('order_id', order.data.id);
    expect(transitions.error).toBeNull();
    expect(transitions.data).toEqual([{ actor_user_id: actors[0].id }]);
  });

  it('les deux actions de transition ignorent les champs de statut et montant supplémentaires', async () => {
    for (const action of ['transition', 'legacy'] as const) {
      const order = await admin
        .from('orders')
        .insert({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          order_number: `a3-transition-${crypto.randomUUID()}`,
          total_amount: 100,
          currency: 'XOF',
          order_state: 'open',
          call_state: 'to_call',
          delivery_state: 'unassigned',
          cash_state: 'not_due',
        })
        .select('id')
        .single();
      expect(order.error).toBeNull();
      if (!order.data) throw new Error('order fixture missing');
      const extra = {
        merchant_account_id: actors[1].merchant,
        shop_id: actors[1].shop,
        created_by: actors[1].id,
        id: crypto.randomUUID(),
        role: 'owner',
        status: 'delivered',
        order_state: 'completed',
        total_amount: 999999,
        is_admin: true,
      };
      const result =
        action === 'transition'
          ? await transitionOrderStatusAction({
              orderId: order.data.id,
              to: 'TENTEE',
              ...extra,
            })
          : await updateCodStatusAction({
              orderId: order.data.id,
              codStatus: 'TENTEE',
              ...extra,
            });
      expect(result?.data?.ok).toBe(true);
      const persisted = await admin
        .from('orders')
        .select('id,merchant_account_id,shop_id,total_amount,order_state,cod_status')
        .eq('id', order.data.id)
        .single();
      expect(persisted.error).toBeNull();
      expect(persisted.data).toMatchObject({
        id: order.data.id,
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        total_amount: 100,
        order_state: 'open',
        cod_status: 'TENTEE',
      });
    }
  });

  it('la réduction de panier affecté ignore les champs supplémentaires dans chaque ligne', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Réduction synthétique',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const driver = await admin
      .from('driver')
      .insert({
        merchant_account_id: actors[0].merchant,
        full_name: 'Livreur réduction',
        phone: '+221770000017',
      })
      .select('id')
      .single();
    expect(driver.error).toBeNull();
    if (!driver.data) throw new Error('driver fixture missing');
    expect(
      (
        await admin.from('driver_shop').insert({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          driver_id: driver.data.id,
        })
      ).error,
    ).toBeNull();
    const order = await admin
      .from('orders')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        order_number: `a3-reduce-${crypto.randomUUID()}`,
        total_amount: 300,
        currency: 'XOF',
        order_state: 'open',
        call_state: 'validated',
        delivery_state: 'assigned',
        cash_state: 'expected',
        assigned_driver_id: driver.data.id,
        items_summary: [
          {
            product_id: product.data.id,
            title: 'Réduction synthétique',
            quantity: 3,
            price: 100,
          },
        ],
      })
      .select('id')
      .single();
    expect(order.error).toBeNull();
    if (!order.data) throw new Error('order fixture missing');
    expect(
      (
        await admin.from('order_line').insert({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          order_id: order.data.id,
          product_id: product.data.id,
          raw_title: 'Réduction synthétique',
          qty: 3,
          match_status: 'matched',
        })
      ).error,
    ).toBeNull();
    expect(
      (
        await admin.from('stock_movement').insert({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          order_id: order.data.id,
          product_id: product.data.id,
          driver_id: driver.data.id,
          movement_type: 'order_assignment_commit',
          qty: 3,
          idempotency_key: `a3-reduce-${crypto.randomUUID()}`,
          created_by: actors[0].id,
        })
      ).error,
    ).toBeNull();
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'delivered',
      is_admin: true,
      amount_minor: 999999,
    };
    const reduced = await reduceOrderCartPostAssignmentAction({
      orderId: order.data.id,
      lines: [{ productId: product.data.id, quantity: 2, ...extra }],
      ...extra,
    });
    expect(reduced?.data?.ok).toBe(true);
    const line = await admin
      .from('order_line')
      .select('merchant_account_id,shop_id,qty')
      .eq('order_id', order.data.id)
      .single();
    expect(line.error).toBeNull();
    expect(line.data).toEqual({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      qty: 2,
    });
    const persisted = await admin
      .from('orders')
      .select('merchant_account_id,shop_id,total_amount,assigned_driver_id')
      .eq('id', order.data.id)
      .single();
    expect(persisted.error).toBeNull();
    expect(persisted.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      total_amount: 200,
      assigned_driver_id: driver.data.id,
    });
  });

  it('le remplacement du panier ignore les champs supplémentaires, y compris dans les lignes', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Panier synthétique',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const created = await createManualOrderAction({
      customerName: 'Client panier',
      phone: '+221770000016',
      lines: [{ productId: product.data.id, quantity: 1, unitPrice: 100 }],
    });
    expect(created?.data?.ok).toBe(true);
    if (!created?.data?.ok) throw new Error('order fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'delivered',
      is_admin: true,
      amount_minor: 999999,
    };
    const result = await replaceOrderCartAction({
      orderId: created.data.orderId,
      lines: [{ productId: product.data.id, quantity: 2, unitPrice: 150, ...extra }],
      ...extra,
    });
    expect(result?.data?.ok).toBe(true);
    const order = await admin
      .from('orders')
      .select('id,merchant_account_id,shop_id,total_amount,order_state')
      .eq('id', created.data.orderId)
      .single();
    expect(order.error).toBeNull();
    expect(order.data).toMatchObject({
      id: created.data.orderId,
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      total_amount: 300,
      order_state: 'open',
    });
    const lines = await admin
      .from('order_line')
      .select('id,merchant_account_id,shop_id,product_id,qty')
      .eq('order_id', created.data.orderId);
    expect(lines.error).toBeNull();
    expect(lines.data).toHaveLength(1);
    expect(lines.data?.[0]).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      product_id: product.data.id,
      qty: 2,
    });
    expect(lines.data?.[0]?.id).not.toBe(extra.id);
  });

  it('le stock attribué au livreur et son retour ignorent les champs supplémentaires', async () => {
    const product = await admin
      .from('product')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        title: 'Stock livreur synthétique',
      })
      .select('id')
      .single();
    expect(product.error).toBeNull();
    if (!product.data) throw new Error('product fixture missing');
    const driver = await admin
      .from('driver')
      .insert({
        merchant_account_id: actors[0].merchant,
        full_name: 'Livreur stock',
        phone: '+221770000015',
      })
      .select('id')
      .single();
    expect(driver.error).toBeNull();
    if (!driver.data) throw new Error('driver fixture missing');
    expect(
      (
        await admin.from('driver_shop').insert({
          merchant_account_id: actors[0].merchant,
          shop_id: actors[0].shop,
          driver_id: driver.data.id,
        })
      ).error,
    ).toBeNull();
    expect(
      (
        await purchaseInAction({
          productId: product.data.id,
          qty: 10,
          unitCost: 100,
        })
      )?.data?.ok,
    ).toBe(true);
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'approved',
      is_admin: true,
      amount_minor: 999999,
    };
    const set = await setDriverStockAction({
      driverId: driver.data.id,
      productId: product.data.id,
      newQty: 2,
      clientRequestId: crypto.randomUUID(),
      ...extra,
    });
    expect(set?.data?.ok).toBe(true);
    const returned = await courierReturnAction({
      productId: product.data.id,
      qty: 1,
      ...extra,
    });
    expect(returned?.data?.ok).toBe(true);
    const rows = await admin
      .from('stock_movement')
      .select('id,merchant_account_id,shop_id,created_by,movement_type,qty,driver_id')
      .eq('product_id', product.data.id)
      .in('movement_type', ['driver_stock_set', 'courier_return']);
    expect(rows.error).toBeNull();
    expect(rows.data).toHaveLength(2);
    for (const row of rows.data ?? []) {
      expect(row).toMatchObject({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        created_by: actors[0].id,
      });
      expect(row.id).not.toBe(extra.id);
    }
    expect(rows.data?.find((row) => row.movement_type === 'driver_stock_set')).toMatchObject({
      qty: 2,
      driver_id: driver.data.id,
    });
    expect(rows.data?.find((row) => row.movement_type === 'courier_return')).toMatchObject({
      qty: 1,
    });
  });

  it('les changements de membre ignorent les champs supplémentaires privilégiés', async () => {
    const target = await admin.auth.admin.createUser({
      email: `a3-member-${crypto.randomUUID()}@example.com`,
      password,
      email_confirm: true,
    });
    expect(target.error).toBeNull();
    if (!target.data.user) throw new Error('member fixture missing');
    ids.push(target.data.user.id);
    expect(
      (await admin.from('merchant_account').delete().eq('owner_user_id', target.data.user.id))
        .error,
    ).toBeNull();
    const member = await admin
      .from('merchant_member')
      .insert({
        merchant_account_id: actors[0].merchant,
        user_id: target.data.user.id,
        role: 'agent',
      })
      .select('id')
      .single();
    expect(member.error).toBeNull();
    if (!member.data) throw new Error('membership fixture missing');
    const extra = {
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      user_id: actors[1].id,
      created_by: actors[1].id,
      id: crypto.randomUUID(),
      role: 'owner',
      status: 'accepted',
      is_admin: true,
      amount_minor: 999999,
    };
    const changed = await changeRoleAction({
      memberId: member.data.id,
      newRole: 'manager',
      ...extra,
    });
    expect(changed?.data?.ok).toBe(true);
    const row = await admin
      .from('merchant_member')
      .select('id,merchant_account_id,user_id,role')
      .eq('id', member.data.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toEqual({
      id: member.data.id,
      merchant_account_id: actors[0].merchant,
      user_id: target.data.user.id,
      role: 'manager',
    });
    const removed = await removeMemberAction({
      memberId: member.data.id,
      ...extra,
    });
    expect(removed?.data?.ok).toBe(true);
    const remaining = await admin.from('merchant_member').select('id').eq('id', member.data.id);
    expect(remaining.error).toBeNull();
    expect(remaining.data).toEqual([]);
    const foreign = await admin
      .from('merchant_member')
      .select('role')
      .eq('user_id', actors[1].id)
      .single();
    expect(foreign.error).toBeNull();
    expect(foreign.data?.role).toBe('owner');
  });

  it('la journalisation d’appel ignore les identifiants et statuts supplémentaires', async () => {
    const order = await admin
      .from('orders')
      .insert({
        merchant_account_id: actors[0].merchant,
        shop_id: actors[0].shop,
        order_number: `a3-call-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        order_state: 'open',
        call_state: 'to_call',
        delivery_state: 'unassigned',
        cash_state: 'not_due',
      })
      .select('id')
      .single();
    expect(order.error).toBeNull();
    if (!order.data) throw new Error('order fixture missing');
    const forged = crypto.randomUUID();
    const input = {
      orderId: order.data.id,
      outcome: 'SANS_REPONSE' as const,
      merchant_account_id: actors[1].merchant,
      shop_id: actors[1].shop,
      agent_user_id: actors[1].id,
      created_by: actors[1].id,
      id: forged,
      role: 'owner',
      status: 'delivered',
      is_admin: true,
      total_amount: 999999,
    };
    const result = await logCallAction(input);
    expect(result?.data?.ok).toBe(true);
    const call = await admin
      .from('call_log')
      .select('id,merchant_account_id,shop_id,agent_user_id,outcome')
      .eq('order_id', order.data.id)
      .single();
    expect(call.error).toBeNull();
    expect(call.data).toMatchObject({
      merchant_account_id: actors[0].merchant,
      shop_id: actors[0].shop,
      agent_user_id: actors[0].id,
      outcome: 'SANS_REPONSE',
    });
    expect(call.data?.id).not.toBe(forged);
  });
});
