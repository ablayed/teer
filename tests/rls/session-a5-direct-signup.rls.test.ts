import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const password = 'SyntheticSignup123!';
const users: string[] = [];

describe.skipIf(!serviceKey)('A5 — inscription directe GoTrue', () => {
  it('avant confirmation ne délivre pas de session ; après confirmation isole un marchand existant', async () => {
    const admin = createClient<Database>(url, serviceKey, options);
    const ownerEmail = `a5-owner-${crypto.randomUUID()}@example.com`;
    const owner = await admin.auth.admin.createUser({
      email: ownerEmail,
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
    const shop = await admin
      .from('shop')
      .select('id')
      .eq('merchant_account_id', account.data.id)
      .eq('is_default', true)
      .single();
    expect(shop.error).toBeNull();
    if (!shop.data) throw new Error('shop fixture missing');
    const order = await admin
      .from('orders')
      .insert({
        merchant_account_id: account.data.id,
        shop_id: shop.data.id,
        order_number: `a5-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        cod_status: 'A_APPELER',
        order_state: 'open',
        call_state: 'to_call',
        delivery_state: 'unassigned',
        cash_state: 'not_due',
      })
      .select('id')
      .single();
    expect(order.error).toBeNull();
    if (!order.data) throw new Error('order fixture missing');

    const address = `a5-signup-${crypto.randomUUID()}@example.com`;
    const signup = await fetch(`${url}/auth/v1/signup`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: address, password }),
    });
    expect(signup.status).toBe(200);
    const body = await signup.json();
    expect(body.id).toBeTruthy();
    users.push(body.id);
    expect(body.access_token).toBeUndefined();
    expect(body.refresh_token).toBeUndefined();
    const unconfirmed = await admin.auth.admin.getUserById(body.id);
    expect(unconfirmed.error).toBeNull();
    expect(unconfirmed.data.user?.email_confirmed_at).toBeFalsy();

    const client = createClient<Database>(url, anonKey, options);
    const before = await client.auth.signInWithPassword({ email: address, password });
    expect(before.data.session).toBeNull();
    expect(before.error?.code).toBe('email_not_confirmed');
    const anonymousRead = await client
      .from('merchant_account')
      .select('id')
      .eq('id', account.data.id);
    expect(anonymousRead.data ?? []).toEqual([]);
    const anonymousOrder = await client.from('orders').select('id').eq('id', order.data.id);
    expect(anonymousOrder.data ?? []).toEqual([]);

    const confirm = await admin.auth.admin.updateUserById(body.id, { email_confirm: true });
    expect(confirm.error).toBeNull();
    const login = await client.auth.signInWithPassword({ email: address, password });
    expect(login.error).toBeNull();
    expect(login.data.session).not.toBeNull();
    const foreign = await client.from('merchant_account').select('id').eq('id', account.data.id);
    expect(foreign.error).toBeNull();
    expect(foreign.data).toEqual([]);
    const foreignMembership = await client
      .from('merchant_member')
      .select('id')
      .eq('merchant_account_id', account.data.id);
    expect(foreignMembership.error).toBeNull();
    expect(foreignMembership.data).toEqual([]);
    const foreignOrder = await client.from('orders').select('id').eq('id', order.data.id);
    expect(foreignOrder.error).toBeNull();
    expect(foreignOrder.data).toEqual([]);
    const ownerClient = createClient<Database>(url, anonKey, options);
    expect(
      (await ownerClient.auth.signInWithPassword({ email: ownerEmail, password })).error,
    ).toBeNull();
    const visible = await ownerClient.from('orders').select('id').eq('id', order.data.id);
    expect(visible.error).toBeNull();
    expect(visible.data).toHaveLength(1);
    const own = await client
      .from('merchant_member')
      .select('merchant_account_id,role')
      .eq('user_id', body.id)
      .single();
    expect(own.error).toBeNull();
    expect(own.data?.role).toBe('owner');
    expect(own.data?.merchant_account_id).not.toBe(account.data.id);
  });
});

afterAll(async () => {
  if (!serviceKey) return;
  const admin = createClient<Database>(url, serviceKey, options);
  for (const id of users) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});
