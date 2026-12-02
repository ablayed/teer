import type { Database } from '@/lib/supabase/database.types';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestPostgresClient } from '../helpers/postgres-client';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => state.client }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/email/signup-confirmation', () => ({ sendSignupConfirmationEmail: async () => {} }));
vi.mock('@/lib/email/team-invitation', () => ({ sendTeamInvitationEmail: async () => {} }));
vi.mock('@/lib/security/auth-rate-limit', () => ({
  checkAuthRateLimit: async () => ({ ok: true }),
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/legal/consent', () => ({
  getSignupConsentDocuments: async () => ({ ok: true, documents: [] }),
  persistSignupConsents: async () => ({ ok: true }),
  deleteUserForFailedSignup: async () => {},
}));
vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY:
      process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
  publicEnv: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY:
      process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
}));

const { signUpAction } = await import('@/lib/actions/auth');
const { inviteMemberAction, changeRoleAction } = await import('@/lib/actions/team');
const { listExpenseCategoriesAction } = await import('@/lib/actions/expenses');
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const password = 'SyntheticTest123!';
type Client = SupabaseClient<Database>;
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const admin = createClient<Database>(url, serviceKey, options);
const users: string[] = [];
const email = (label: string) => `a4-${label}-${crypto.randomUUID()}@example.com`;

async function createUser(label: string) {
  const address = email(label);
  const { data, error } = await admin.auth.admin.createUser({
    email: address,
    password,
    email_confirm: true,
  });
  expect(error).toBeNull();
  if (!data.user) throw new Error('fixture user missing');
  users.push(data.user.id);
  return { id: data.user.id, email: address };
}

async function account(userId: string) {
  const result = await admin
    .from('merchant_member')
    .select('id,merchant_account_id,role')
    .eq('user_id', userId)
    .single();
  if (result.error || !result.data) throw result.error ?? new Error('membership missing');
  return result.data;
}

async function login(address: string): Promise<Client> {
  const client = createClient<Database>(url, anonKey, options);
  const result = await client.auth.signInWithPassword({ email: address, password });
  if (result.error) throw result.error;
  return client;
}

let ownerB: Awaited<ReturnType<typeof createUser>>;
let merchantB: string;
let agent: Awaited<ReturnType<typeof createUser>>;
let manager: Awaited<ReturnType<typeof createUser>>;
let agentMember: Awaited<ReturnType<typeof account>>;
let managerMember: Awaited<ReturnType<typeof account>>;

beforeAll(async () => {
  ownerB = await createUser('owner-b');
  merchantB = (await account(ownerB.id)).merchant_account_id;
  const ownerA = await createUser('owner-a');
  const merchantA = (await account(ownerA.id)).merchant_account_id;
  agent = await createUser('agent');
  manager = await createUser('manager');
  for (const [user, role] of [
    [agent, 'agent'],
    [manager, 'manager'],
  ] as const) {
    const removed = await admin.from('merchant_account').delete().eq('owner_user_id', user.id);
    expect(removed.error).toBeNull();
    const inserted = await admin
      .from('merchant_member')
      .insert({ merchant_account_id: merchantA, user_id: user.id, role });
    expect(inserted.error).toBeNull();
  }
  agentMember = await account(agent.id);
  managerMember = await account(manager.id);
});

afterAll(async () => {
  for (const id of users) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});

describe.skipIf(!serviceKey)('A4 — élévation de privilèges', () => {
  it('ignore les champs privilégiés ajoutés à l’action inscription', async () => {
    const address = email('signup');
    state.client = createClient<Database>(url, anonKey, options);
    const result = await signUpAction({
      email: address,
      password,
      acceptedLegal: true,
      role: 'owner',
      merchant_account_id: merchantB,
      is_admin: true,
    } as Parameters<typeof signUpAction>[0]);
    expect(result?.data).toMatchObject({ ok: true });
    const listed = await admin.auth.admin.listUsers({ perPage: 1000 });
    const user = listed.data.users.find((u) => u.email === address);
    expect(user).toBeDefined();
    if (!user) throw new Error('signup user missing');
    users.push(user.id);
    const member = await account(user.id);
    expect(member.role).toBe('owner');
    expect(member.merchant_account_id).not.toBe(merchantB);
    expect(user.user_metadata.role).toBeUndefined();
    expect(user.user_metadata.merchant_account_id).toBeUndefined();
    expect(user.user_metadata.is_admin).toBeUndefined();
  });

  it('ignore les métadonnées falsifiées pour une action réservée et les lectures du marchand B', async () => {
    state.client = await login(ownerB.email);
    const positive = await listExpenseCategoriesAction({});
    expect(positive?.data?.ok).toBe(true);
    const client = await login(agent.email);
    const update = await client.auth.updateUser({
      data: { role: 'owner', merchant_account_id: merchantB },
    });
    expect(update.error).toBeNull();
    state.client = client;
    const action = await listExpenseCategoriesAction({});
    expect(action?.serverError).toBe('UNEXPECTED_ERROR');
    const read = await client.from('merchant_account').select('id').eq('id', merchantB);
    expect(read.error).toBeNull();
    expect(read.data).toEqual([]);
    expect(await account(agent.id)).toEqual(agentMember);
  });

  it.each(['agent', 'manager'] as const)(
    '%s ne peut pas devenir owner ni inviter un owner',
    async (role) => {
      const actor = role === 'agent' ? agent : manager;
      const member = role === 'agent' ? agentMember : managerMember;
      state.client = await login(actor.email);
      const changed = await changeRoleAction({ memberId: member.id, newRole: 'owner' });
      if (role === 'agent') expect(changed?.serverError).toBe('UNEXPECTED_ERROR');
      else expect(changed?.data).toEqual({ ok: false, errorCode: 'forbidden' });
      const inviteEmail = email(`owner-invite-${role}`);
      const invited = await inviteMemberAction({
        email: inviteEmail,
        role: 'owner',
      } as unknown as Parameters<typeof inviteMemberAction>[0]);
      if (role === 'agent') expect(invited?.serverError).toBe('UNEXPECTED_ERROR');
      else expect(invited?.validationErrors).toBeDefined();
      expect(await account(actor.id)).toEqual(member);
      const rows = await admin.from('invitation').select('id').eq('email', inviteEmail);
      expect(rows.error).toBeNull();
      expect(rows.data).toEqual([]);
    },
  );

  it('aucune policy du catalogue ne dépend des métadonnées utilisateur', async () => {
    const pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    );
    await pg.connect();
    try {
      const { rows } = await pg.query(
        `select schemaname, tablename, policyname from pg_policies where coalesce(qual, '') ~* '(raw_user_meta_data|user_metadata)' or coalesce(with_check, '') ~* '(raw_user_meta_data|user_metadata)'`,
      );
      expect(rows).toEqual([]);
    } finally {
      await pg.end();
    }
  });
});
