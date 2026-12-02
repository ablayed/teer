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
  it('les SECURITY DEFINER publics fixent search_path et ne sont pas appelables par anon hors triggers', async () => {
    const pg = createTestPostgresClient(
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    );
    await pg.connect();
    try {
      const result = await pg.query(
        `select p.proname, t.typname, p.proconfig, has_function_privilege('anon',p.oid,'EXECUTE') as anon from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_type t on t.oid=p.prorettype where n.nspname='public' and p.prosecdef order by p.proname`,
      );
      expect(result.rows.length).toBeGreaterThan(0);
      for (const row of result.rows) {
        expect(
          (row.proconfig ?? []).some((value: string) => value.startsWith('search_path=')),
          row.proname,
        ).toBe(true);
        if (row.anon) expect(row.typname, row.proname).toBe('trigger');
      }
    } finally {
      await pg.end();
    }
  });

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
    const driver = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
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
    const foreignEmail = `a6-foreign-owner-${crypto.randomUUID()}@example.com`;
    const foreignOwner = await admin.auth.admin.createUser({
      email: foreignEmail,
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
    const foreignShop = await admin
      .from('shop')
      .select('id')
      .eq('merchant_account_id', foreignAccount.data.id)
      .eq('is_default', true)
      .single();
    expect(foreignShop.error).toBeNull();
    if (!foreignShop.data) throw new Error('foreign shop fixture missing');
    const foreignDriver = await admin
      .from('driver')
      .insert({
        merchant_account_id: foreignAccount.data.id,
        full_name: 'Livreur étranger synthétique',
        phone: '+221770000020',
      })
      .select('id')
      .single();
    expect(foreignDriver.error).toBeNull();
    if (!foreignDriver.data) throw new Error('foreign driver fixture missing');
    expect(
      (
        await admin.from('driver_shop').insert({
          merchant_account_id: foreignAccount.data.id,
          shop_id: foreignShop.data.id,
          driver_id: foreignDriver.data.id,
        })
      ).error,
    ).toBeNull();
    const signed = createClient<Database>(url, anonKey, options);
    const login = await signed.auth.signInWithPassword({ email, password });
    expect(login.error).toBeNull();
    if (!login.data.session) throw new Error('driver session missing');
    const anonymous = createClient<Database>(url, anonKey, options);
    const ownerClient = createClient<Database>(url, anonKey, options);
    expect(
      (
        await ownerClient.auth.signInWithPassword({
          email: foreignEmail,
          password,
        })
      ).error,
    ).toBeNull();
    const args = {
      p_merchant_account_id: foreignAccount.data.id,
      p_driver_id: foreignDriver.data.id,
      p_shop_id: foreignShop.data.id,
    };
    const positive = await ownerClient.rpc('is_driver_in_shop', args);
    expect(positive.error).toBeNull();
    expect(positive.data).toBe(true);
    const visibleStore = await ownerClient.rpc('get_my_store', {
      p_shop_id: foreignShop.data.id,
    });
    expect(visibleStore.error).toBeNull();
    expect(visibleStore.data).toHaveLength(1);
    const delivered = await admin
      .from('orders')
      .insert({
        merchant_account_id: foreignAccount.data.id,
        shop_id: foreignShop.data.id,
        order_number: `a6-${crypto.randomUUID()}`,
        total_amount: 100,
        currency: 'XOF',
        order_state: 'open',
        call_state: 'validated',
        delivery_state: 'delivered',
        cash_state: 'collected',
        assigned_driver_id: foreignDriver.data.id,
        payment_channel_at_delivery: 'ESPECES',
        cash_collectable_minor: 100,
        cash_collected_at: new Date().toISOString(),
      })
      .select('id')
      .single();
    expect(delivered.error).toBeNull();
    const cashArgs = { p_merchant: foreignAccount.data.id };
    const financeArgs = {
      p_merchant: foreignAccount.data.id,
      p_shop_id: foreignShop.data.id,
      p_from: new Date(Date.now() - 86400000).toISOString(),
      p_to: new Date(Date.now() + 86400000).toISOString(),
    };
    const cashPositive = await ownerClient.rpc('cash_aging', cashArgs);
    expect(cashPositive.error).toBeNull();
    expect(cashPositive.data?.some((row) => row.driver_id === foreignDriver.data.id)).toBe(true);
    const financePositive = await ownerClient.rpc('finance_kpis', financeArgs);
    expect(financePositive.error).toBeNull();
    expect(financePositive.data?.length).toBeGreaterThan(0);
    for (const name of ['cash_aging', 'finance_kpis'] as const) {
      const params = name === 'cash_aging' ? cashArgs : financeArgs;
      const noSession = await anonymous.rpc(name, params);
      expect(noSession.error?.code).toBe('42501');
      const foreignSession = await signed.rpc(name, params);
      expect(foreignSession.error).toBeNull();
      expect(foreignSession.data).toEqual([]);
    }
    const anonymousProbe = await anonymous.rpc('is_driver_in_shop', args);
    expect(anonymousProbe.error?.code).toBe('42501');
    const anonymousStore = await anonymous.rpc('get_my_store', {
      p_shop_id: foreignShop.data.id,
    });
    expect(anonymousStore.error?.code).toBe('42501');
    const driverProbe = await signed.rpc('is_driver_in_shop', args);
    expect(driverProbe.error).toBeNull();
    expect(driverProbe.data).toBe(false);
    const driverStore = await signed.rpc('get_my_store', {
      p_shop_id: foreignShop.data.id,
    });
    expect(driverStore.error).toBeNull();
    expect(driverStore.data).toEqual([]);
    for (const token of [anonKey, login.data.session.access_token]) {
      const response = await fetch(`${url}/graphql/v1`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: 'query { __schema { queryType { fields { name } } } }',
        }),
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
      const content = JSON.stringify({
        marker: `private-${crypto.randomUUID()}`,
      });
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
