import type { Database } from '@/lib/supabase/database.types';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestPostgresClient } from '../helpers/postgres-client';

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const users: string[] = [];

describe.skipIf(!key)('A6 — vues et stockage', () => {
  it('toutes les vues publiques du catalogue exécutent avec les droits de l’appelant', async () => {
    const pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    );
    await pg.connect();
    try {
      const views = await pg.query(
        "select c.relname, c.reloptions from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v' order by c.relname",
      );
      expect(views.rows.length).toBeGreaterThan(0);
      for (const row of views.rows)
        expect(row.reloptions, row.relname).toContain('security_invoker=true');
    } finally {
      await pg.end();
    }
  });

  it('anonyme et utilisateur lié à un livreur ne lisent ni ne listent un objet privé synthétique', async () => {
    const admin = createClient<Database>(url, key, options);
    const password = 'SyntheticSurface123!';
    const email = `a6-driver-${crypto.randomUUID()}@example.com`;
    const driver = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    expect(driver.error).toBeNull();
    if (!driver.data.user) throw new Error('driver fixture missing');
    users.push(driver.data.user.id);
    expect(
      (await admin.from('merchant_account').delete().eq('owner_user_id', driver.data.user.id))
        .error,
    ).toBeNull();
    const owner = await admin.auth.admin.createUser({
      email: `a6-owner-${crypto.randomUUID()}@example.com`,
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
    const foreignOwner = await admin.auth.admin.createUser({
      email: `a6-foreign-owner-${crypto.randomUUID()}@example.com`,
      password,
      email_confirm: true,
    });
    expect(foreignOwner.error).toBeNull();
    if (!foreignOwner.data.user) throw new Error('foreign owner fixture missing');
    users.push(foreignOwner.data.user.id);
    const foreignAccount = await admin
      .from('merchant_account')
      .select('id')
      .eq('owner_user_id', foreignOwner.data.user.id)
      .single();
    expect(foreignAccount.error).toBeNull();
    if (!foreignAccount.data) throw new Error('foreign merchant fixture missing');
    const inserted = await admin.from('driver').insert({
      merchant_account_id: account.data.id,
      user_id: driver.data.user.id,
      full_name: 'Livreur synthétique',
      phone: '+221770000014',
    });
    expect(inserted.error).toBeNull();
    const signed = createClient<Database>(url, anonKey, options);
    const login = await signed.auth.signInWithPassword({ email, password });
    expect(login.error).toBeNull();
    if (!login.data.session) throw new Error('driver session missing');
    const anonymous = createClient<Database>(url, anonKey, options);
    for (const token of [anonKey, login.data.session.access_token]) {
      const response = await fetch(`${url}/graphql/v1`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: 'query { __schema { queryType { fields { name } } } }' }),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data).toBeUndefined();
      expect(body.errors).toEqual([{ message: 'pg_graphql extension is not enabled.' }]);
    }
    const buckets = await admin.storage.listBuckets();
    expect(buckets.error).toBeNull();
    if (!buckets.data) throw new Error('bucket listing unavailable');
    expect(buckets.data.length).toBeGreaterThan(0);
    let privateBuckets = 0;
    for (const bucket of buckets.data) {
      if (bucket.public) continue;
      privateBuckets += 1;
      const filename = `a6-${crypto.randomUUID()}.json`;
      const name = `${foreignAccount.data.id}/${filename}`;
      const content = JSON.stringify({ marker: `private-${crypto.randomUUID()}` });
      const uploaded = await admin.storage
        .from(bucket.id)
        .upload(name, new Blob([content], { type: 'application/json' }));
      expect(uploaded.error).toBeNull();
      try {
        const control = await admin.storage.from(bucket.id).download(name);
        expect(control.error).toBeNull();
        expect(await control.data?.text()).toBe(content);
        for (const client of [anonymous, signed]) {
          const listing = await client.storage
            .from(bucket.id)
            .list(foreignAccount.data.id, { search: filename });
          expect(listing.data ?? []).toEqual([]);
          const download = await client.storage.from(bucket.id).download(name);
          expect(download.data).toBeNull();
          expect(download.error).not.toBeNull();
        }
      } finally {
        expect((await admin.storage.from(bucket.id).remove([name])).error).toBeNull();
      }
    }
    expect(privateBuckets).toBeGreaterThan(0);
  });
});

afterAll(async () => {
  if (!key) return;
  const admin = createClient<Database>(url, key, options);
  for (const id of users) {
    await admin.from('audit_log').delete().eq('actor_user_id', id);
    await admin.from('merchant_account').delete().eq('owner_user_id', id);
    await admin.auth.admin.deleteUser(id);
  }
});
