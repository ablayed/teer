import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const password = 'session-a6-writeoff-synthetic-password';
const userIds: string[] = [];
const run = it.skipIf(!url || !anonKey || !serviceKey);

type Client = SupabaseClient;

function client(key: string): Client {
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function confirmedUser(admin: Client, label: string) {
  const email = `session-a6-writeoff-${label}-${crypto.randomUUID()}@example.test`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !data.user) throw error ?? new Error('Synthetic user creation failed');
  userIds.push(data.user.id);
  return { id: data.user.id, email };
}

async function ownerFixture(admin: Client, label: string) {
  const user = await confirmedUser(admin, label);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const { data } = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', user.id)
      .maybeSingle();
    if (data?.id) return { ...user, merchantId: data.id };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Synthetic onboarding did not create the owner merchant');
}

async function signedIn(email: string): Promise<Client> {
  const signed = client(anonKey);
  const { error } = await signed.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return signed;
}

async function seedShortfall(admin: Client, merchantId: string, driverId: string, ownerId: string) {
  const marker = `session-a6-writeoff-${crypto.randomUUID()}`;
  const { data: settlement, error: settlementError } = await admin
    .from('cash_settlement')
    .insert({
      merchant_account_id: merchantId,
      driver_id: driverId,
      amount_received_minor: 500,
      method: 'ESPECES',
      note: marker,
      client_request_id: crypto.randomUUID(),
      created_by: ownerId,
    })
    .select('id')
    .single();
  if (settlementError || !settlement)
    throw settlementError ?? new Error('Synthetic settlement seed failed');

  const { data: shortfall, error: shortfallError } = await admin
    .from('settlement_shortfall')
    .insert({
      settlement_id: settlement.id,
      merchant_account_id: merchantId,
      driver_id: driverId,
      expected_minor: 1000,
      received_minor: 500,
      resolution: 'ROLLED_FORWARD',
    })
    .select('id')
    .single();
  if (shortfallError || !shortfall)
    throw shortfallError ?? new Error('Synthetic shortfall seed failed');
  return { shortfallId: shortfall.id, settlementId: settlement.id, marker };
}

afterAll(async () => {
  if (!serviceKey || !url) return;
  const admin = client(serviceKey);
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe('A6 — write_off_shortfall SECURITY DEFINER', () => {
  run(
    'autorise le propriétaire du tenant et refuse agent, propriétaire étranger et anonyme sans effet persistant',
    async () => {
      const admin = client(serviceKey);
      const ownerA = await ownerFixture(admin, 'owner-a');
      const ownerB = await ownerFixture(admin, 'owner-b');
      const agent = await confirmedUser(admin, 'agent-b');
      await admin.from('merchant_account').delete().eq('owner_user_id', agent.id);
      const { error: memberError } = await admin.from('merchant_member').insert({
        merchant_account_id: ownerB.merchantId,
        role: 'agent',
        user_id: agent.id,
      });
      if (memberError) throw memberError;

      const { data: driver, error: driverError } = await admin
        .from('driver')
        .insert({
          merchant_account_id: ownerB.merchantId,
          full_name: 'Synthetic A6 driver',
          phone: `+22177${Date.now().toString().slice(-7)}`,
          is_active: true,
        })
        .select('id')
        .single();
      if (driverError || !driver) throw driverError ?? new Error('Synthetic driver seed failed');

      const own = await seedShortfall(admin, ownerB.merchantId, driver.id, ownerB.id);
      const ownerBClient = await signedIn(ownerB.email);
      const legitimate = await ownerBClient.rpc('write_off_shortfall', {
        p_merchant: ownerB.merchantId,
        p_shortfall_id: own.shortfallId,
        p_reason: 'synthetic owner witness',
        p_actor: ownerB.id,
      });
      expect(legitimate.error).toBeNull();
      expect(legitimate.data).toMatchObject({ ok: true, shortfallId: own.shortfallId });
      const { data: resolved, error: resolvedError } = await admin
        .from('settlement_shortfall')
        .select('resolution, reason')
        .eq('id', own.shortfallId)
        .single();
      expect(resolvedError).toBeNull();
      expect(resolved?.resolution).toBe('WRITTEN_OFF');

      const deniedTarget = await seedShortfall(admin, ownerB.merchantId, driver.id, ownerB.id);
      const shortfallBefore = await admin
        .from('settlement_shortfall')
        .select('*')
        .eq('id', deniedTarget.shortfallId)
        .single();
      const settlementBefore = await admin
        .from('cash_settlement')
        .select('*')
        .eq('merchant_account_id', ownerB.merchantId)
        .like('note', 'session-a6-writeoff-%')
        .order('id');
      const auditBefore = await admin
        .from('audit_log')
        .select('*')
        .eq('merchant_account_id', ownerB.merchantId)
        .eq('action', 'shortfall_written_off')
        .eq('resource_id', deniedTarget.shortfallId);
      expect(shortfallBefore.error).toBeNull();
      expect(settlementBefore.error).toBeNull();
      expect(auditBefore.error).toBeNull();

      const agentClient = await signedIn(agent.email);
      const ownerAClient = await signedIn(ownerA.email);
      const anonymous = client(anonKey);
      for (const actor of [agentClient, ownerAClient, anonymous]) {
        const denied = await actor.rpc('write_off_shortfall', {
          p_merchant: ownerB.merchantId,
          p_shortfall_id: deniedTarget.shortfallId,
          p_reason: 'unauthorized synthetic attempt',
          p_actor: ownerB.id,
        });
        expect(denied.error).not.toBeNull();
      }

      const shortfallAfter = await admin
        .from('settlement_shortfall')
        .select('*')
        .eq('id', deniedTarget.shortfallId)
        .single();
      const settlementAfter = await admin
        .from('cash_settlement')
        .select('*')
        .eq('merchant_account_id', ownerB.merchantId)
        .like('note', 'session-a6-writeoff-%')
        .order('id');
      const auditAfter = await admin
        .from('audit_log')
        .select('*')
        .eq('merchant_account_id', ownerB.merchantId)
        .eq('action', 'shortfall_written_off')
        .eq('resource_id', deniedTarget.shortfallId);
      expect(shortfallAfter.error).toBeNull();
      expect(settlementAfter.error).toBeNull();
      expect(auditAfter.error).toBeNull();
      expect(shortfallAfter.data).toEqual(shortfallBefore.data);
      expect(settlementAfter.data).toEqual(settlementBefore.data);
      expect(auditAfter.data).toEqual(auditBefore.data);
    },
  );
});
