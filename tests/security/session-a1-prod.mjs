import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { startHttpHarness } from './m1-http-cases.mjs';

for (const line of fs.readFileSync('.env.test', 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Za-z_][A-Za-z_0-9]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
}
const db = new URL(process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL);
assert.equal(db.hostname, '127.0.0.1');
assert.equal(db.port, '54321');
process.env.ENABLE_PRIMITIVES_DEMO = '0';
process.env.E2E_TEST_MODE = '0';
process.env.QSTASH_SWEEP_URL = 'http://127.0.0.1:3010/api/internal/shopify-webhook-sweep';
process.env.QSTASH_CURRENT_SIGNING_KEY = 'synthetic-current-only';
process.env.QSTASH_NEXT_SIGNING_KEY = 'synthetic-next-only';
process.env.CRON_SECRET = 'synthetic-cron-only';
const admin = createClient(db.href, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});
let server;
let userId;
let cookie;
let merchantId;
let shopId;
let manifest;

before(async () => {
  const address = `a1-${randomUUID()}@example.com`;
  const password = 'SyntheticRoute123!';
  const user = await admin.auth.admin.createUser({ email: address, password, email_confirm: true });
  assert.ok(!user.error && user.data.user);
  userId = user.data.user.id;
  const account = await admin
    .from('merchant_account')
    .update({ onboarded_at: new Date().toISOString() })
    .eq('owner_user_id', userId)
    .select('id')
    .single();
  assert.ok(!account.error && account.data);
  merchantId = account.data.id;
  const shop = await admin
    .from('shop')
    .select('id')
    .eq('merchant_account_id', merchantId)
    .eq('is_default', true)
    .single();
  assert.ok(!shop.error && shop.data);
  shopId = shop.data.id;
  const docs = await admin
    .from('legal_documents')
    .select('type,version,content_hash')
    .eq('is_current', true)
    .in('type', ['cgu', 'privacy', 'mentions', 'dpa']);
  assert.ok(!docs.error && docs.data.length === 4);
  const consent = await admin.from('user_consents').insert(
    docs.data.map((d) => ({
      user_id: userId,
      document_type: d.type,
      document_version: d.version,
      content_hash: d.content_hash,
      method: 'signup_checkbox',
    })),
  );
  assert.ifError(consent.error);
  const jar = new Map();
  const client = createServerClient(
    db.href,
    process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        setAll: (values) => {
          for (const { name, value } of values) jar.set(name, value);
        },
      },
    },
  );
  assert.ifError((await client.auth.signInWithPassword({ email: address, password })).error);
  cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  ({ server, manifest } = await startHttpHarness(db));
});

after(async () => {
  server?.kill();
  if (userId) {
    await admin.from('audit_log').delete().eq('actor_user_id', userId);
    await admin.from('user_consents').delete().eq('user_id', userId);
    await admin.from('merchant_account').delete().eq('owner_user_id', userId);
    await admin.auth.admin.deleteUser(userId);
  }
});

test('la galerie de développement est absente du build local pour un owner authentifié', async () => {
  const result = await fetch('http://127.0.0.1:3010/dev/primitives', {
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(result.status, 404);
});

for (const route of ['/admin', '/debug', '/test', '/internal']) {
  test(`${route} absent du build local`, async () => {
    const result = await fetch(`http://127.0.0.1:3010${route}`, { redirect: 'manual' });
    assert.equal(result.status, 404);
  });
}

test('la route interne refuse une requête non signée', async () => {
  const result = await fetch('http://127.0.0.1:3010/api/internal/shopify-webhook-sweep', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(result.status, 401);
  assert.deepEqual(await result.json(), { error: 'unauthorized' });
});

for (const route of [
  '/api/cron/keep-alive',
  '/api/cron/shopify-webhook-retry',
  '/api/cron/shopify-pcd-retention',
  '/api/cron/shopify-reconcile',
]) {
  test(`${route} refuse sans secret`, async () => {
    const result = await fetch(`http://127.0.0.1:3010${route}`);
    assert.equal(result.status, 401);
  });
}

test('A2 : création de livreur refuse sans cookie, même avec x-middleware-subrequest', async () => {
  const binding = Object.entries(manifest).find(
    ([, value]) => value.exportedName === 'createDriverAction',
  );
  assert.ok(binding, 'action absente du build');
  const id = binding[0];
  const actionUrl = `http://127.0.0.1:3010/s/${shopId}/parametres`;
  const call = (phone, headers = {}) =>
    fetch(actionUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        origin: 'http://127.0.0.1:3010',
        'next-action': id,
        'content-type': 'text/plain;charset=UTF-8',
        accept: 'text/x-component',
        ...headers,
      },
      body: JSON.stringify([{ fullName: 'Livreur synthétique', phone }]),
    });
  const positivePhone = '+221770001001';
  const positive = await call(positivePhone, { cookie });
  const positiveText = await positive.text();
  assert.equal(positive.status, 200);
  assert.match(positiveText, /"ok":true/);
  const positiveRows = await admin
    .from('driver')
    .select('id')
    .eq('merchant_account_id', merchantId)
    .eq('phone', positivePhone);
  assert.ifError(positiveRows.error);
  assert.equal(positiveRows.data.length, 1);
  for (const [phone, headers] of [
    ['+221770001002', {}],
    [
      '+221770001003',
      { 'x-middleware-subrequest': 'middleware:middleware:middleware:middleware:middleware' },
    ],
  ]) {
    const response = await call(phone, headers);
    const body = await response.text();
    assert.ok(
      [401, 403, 404].includes(response.status) ||
        (response.status === 200 && body.includes('UNEXPECTED_ERROR')),
      'refus applicatif attendu',
    );
    const rows = await admin
      .from('driver')
      .select('id')
      .eq('merchant_account_id', merchantId)
      .eq('phone', phone);
    assert.ifError(rows.error);
    assert.deepEqual(rows.data, []);
  }
});
