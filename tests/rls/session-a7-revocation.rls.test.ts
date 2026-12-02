import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it, vi } from 'vitest';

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

const { createDriverAction } = await import('@/lib/actions/team');
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anon = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const admin = createClient<Database>(url, key, options);
const users: string[] = [];
const password = 'SyntheticRevoke123!';

afterAll(async () => {
  for (const id of users) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});

describe.skipIf(!key)('A7 — droits actuels et ancien jeton', () => {
  it('la rétrogradation puis le retrait prennent effet avant expiration du même JWT', async () => {
    const owner = await admin.auth.admin.createUser({
      email: `a7-owner-${crypto.randomUUID()}@example.com`,
      password,
      email_confirm: true,
    });
    expect(owner.error).toBeNull();
    if (!owner.data.user) throw new Error('owner fixture missing');
    users.push(owner.data.user.id);
    const merchant = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', owner.data.user.id)
      .single();
    expect(merchant.error).toBeNull();
    if (!merchant.data) throw new Error('merchant fixture missing');
    const shop = await admin
      .from('shop')
      .select('id')
      .eq('merchant_account_id', merchant.data.id)
      .eq('is_default', true)
      .single();
    expect(shop.error).toBeNull();
    if (!shop.data) throw new Error('shop fixture missing');
    state.shop = shop.data.id;
    const address = `a7-manager-${crypto.randomUUID()}@example.com`;
    const manager = await admin.auth.admin.createUser({
      email: address,
      password,
      email_confirm: true,
    });
    expect(manager.error).toBeNull();
    if (!manager.data.user) throw new Error('manager fixture missing');
    users.push(manager.data.user.id);
    expect(
      (await admin.from('merchant_account').delete().eq('owner_user_id', manager.data.user.id))
        .error,
    ).toBeNull();
    const joined = await admin
      .from('merchant_member')
      .insert({
        merchant_account_id: merchant.data.id,
        user_id: manager.data.user.id,
        role: 'manager',
      })
      .select('id')
      .single();
    expect(joined.error).toBeNull();
    if (!joined.data) throw new Error('membership fixture missing');

    const client = createClient<Database>(url, anon, options);
    const signedIn = await client.auth.signInWithPassword({ email: address, password });
    expect(signedIn.error).toBeNull();
    if (!signedIn.data.session) throw new Error('session fixture missing');
    const token = signedIn.data.session.access_token;
    expect(signedIn.data.session.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 30);
    state.client = client;
    const allowed = await createDriverAction({
      fullName: 'Livreur autorisé',
      phone: '+221770000011',
    });
    expect(allowed?.data?.ok).toBe(true);

    const demote = await admin
      .from('merchant_member')
      .update({ role: 'agent' })
      .eq('id', joined.data.id)
      .select('role')
      .single();
    expect(demote.error).toBeNull();
    expect(demote.data?.role).toBe('agent');
    expect((await client.auth.getSession()).data.session?.access_token).toBe(token);
    const demoted = await createDriverAction({
      fullName: 'Livreur refusé',
      phone: '+221770000012',
    });
    expect(demoted?.serverError).toBe('UNEXPECTED_ERROR');
    const noWrite = await admin
      .from('driver')
      .select('id')
      .eq('merchant_account_id', merchant.data.id)
      .eq('phone', '+221770000012');
    expect(noWrite.error).toBeNull();
    expect(noWrite.data).toEqual([]);

    const removed = await admin
      .from('merchant_member')
      .delete()
      .eq('id', joined.data.id)
      .select('id');
    expect(removed.error).toBeNull();
    expect(removed.data).toHaveLength(1);
    const stillValid = await client.auth.getUser(token);
    expect(stillValid.error).toBeNull();
    expect(stillValid.data.user?.id).toBe(manager.data.user.id);
    const hidden = await client.from('merchant_account').select('id').eq('id', merchant.data.id);
    expect(hidden.error).toBeNull();
    expect(hidden.data).toEqual([]);
    const afterRemoval = await createDriverAction({
      fullName: 'Livreur retiré',
      phone: '+221770000013',
    });
    expect(afterRemoval?.serverError).toBe('UNEXPECTED_ERROR');
    const afterRows = await admin
      .from('driver')
      .select('id')
      .eq('merchant_account_id', merchant.data.id)
      .eq('phone', '+221770000013');
    expect(afterRows.error).toBeNull();
    expect(afterRows.data).toEqual([]);
    expect((await client.auth.getSession()).data.session?.access_token).toBe(token);
  });
});
