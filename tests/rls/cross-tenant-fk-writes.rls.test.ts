import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.SUPABASE_URL ?? '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const anonKey = process.env.SUPABASE_ANON_KEY ?? '';
const password = 'cross-tenant-rls-fixture-only';
const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
const users: string[] = [];
const events: string[] = [];

async function makeTenant() {
  const email = `fk-rls-${randomUUID()}@example.com`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw created.error ?? new Error('user missing');
  const userId = created.data.user.id;
  users.push(userId);
  const account = await admin
    .from('merchant_account')
    .select('id')
    .eq('owner_user_id', userId)
    .single();
  if (account.error) throw account.error;
  const shop = await admin
    .from('shop')
    .select('id')
    .eq('merchant_account_id', account.data.id)
    .eq('is_default', true)
    .single();
  if (shop.error) throw shop.error;
  const client = createClient(url, anonKey, { auth: { persistSession: false } });
  const login = await client.auth.signInWithPassword({ email, password });
  if (login.error) throw login.error;
  return { client, merchant: account.data.id as string, shop: shop.data.id as string, userId };
}

describe('direct JWT writes to system-owned references', () => {
  let owner: Awaited<ReturnType<typeof makeTenant>>;
  let other: Awaited<ReturnType<typeof makeTenant>>;
  let conversation1: string;
  let conversation2: string;
  let auditId: string;
  let eventId: string;
  let secondShop: string;

  beforeAll(async () => {
    owner = await makeTenant();
    other = await makeTenant();
    const shop = await admin
      .from('shop')
      .insert({
        merchant_account_id: owner.merchant,
        shop_domain: `fixture-${randomUUID()}.internal`,
        access_token_encrypted: 'enc',
        scopes: 'read_orders',
      })
      .select('id')
      .single();
    if (shop.error) throw shop.error;
    secondShop = shop.data.id;
    const membership = await admin
      .from('shop_member')
      .select('id')
      .eq('shop_id', secondShop)
      .eq('user_id', owner.userId)
      .eq('role', 'owner')
      .single();
    if (membership.error) throw membership.error;
    const conversations = await admin
      .from('ia_conversation')
      .insert([
        { merchant_account_id: owner.merchant, user_id: owner.userId },
        { merchant_account_id: owner.merchant, user_id: owner.userId },
        { merchant_account_id: other.merchant, user_id: other.userId },
      ])
      .select('id');
    if (conversations.error || conversations.data.length !== 3)
      throw conversations.error ?? new Error('conversations missing');
    [conversation1, conversation2] = conversations.data.map((item) => item.id);
    const audit = await admin
      .from('ia_tool_audit')
      .insert({
        merchant_account_id: owner.merchant,
        user_id: owner.userId,
        user_role: 'owner',
        conversation_id: conversation1,
        tool_name: 'fixture',
        allowed: true,
      })
      .select('id')
      .single();
    if (audit.error) throw audit.error;
    auditId = audit.data.id;
    const event = await admin
      .from('webhook_event')
      .insert({
        shopify_webhook_id: randomUUID(),
        topic: 'fixture',
        shop_id: owner.shop,
        status: 'done',
      })
      .select('id')
      .single();
    if (event.error) throw event.error;
    eventId = event.data.id;
    events.push(eventId);
  }, 30_000);

  afterAll(async () => {
    for (const id of events) {
      const result = await admin.from('webhook_event').delete().eq('id', id);
      if (result.error) throw result.error;
    }
    for (const id of users) {
      const account = await admin.from('merchant_account').delete().eq('owner_user_id', id);
      if (account.error) throw account.error;
      const result = await admin.auth.admin.deleteUser(id);
      if (result.error) throw result.error;
    }
  });

  it('refuses direct insertion of an audit entry even for the owner conversation', async () => {
    const toolName = `fixture-${randomUUID()}`;
    const result = await owner.client.from('ia_tool_audit').insert({
      merchant_account_id: owner.merchant,
      user_id: owner.userId,
      user_role: 'owner',
      conversation_id: conversation1,
      tool_name: toolName,
      allowed: true,
    });
    expect(result.error?.code).toBe('42501');
    const persisted = await admin.from('ia_tool_audit').select('id').eq('tool_name', toolName);
    expect(persisted.error).toBeNull();
    expect(persisted.data).toEqual([]);
  });

  it('does not update an audit entry to a second owner conversation', async () => {
    const result = await owner.client
      .from('ia_tool_audit')
      .update({ conversation_id: conversation2 })
      .eq('id', auditId)
      .select('id');
    expect(result.error).toBeNull();
    expect(result.data).toEqual([]);
    const persisted = await admin
      .from('ia_tool_audit')
      .select('conversation_id')
      .eq('id', auditId)
      .single();
    expect(persisted.error).toBeNull();
    expect(persisted.data?.conversation_id).toBe(conversation1);
  });

  it('refuses direct insertion of an event even for the owner shop', async () => {
    const webhookId = randomUUID();
    const result = await owner.client
      .from('webhook_event')
      .insert({ shopify_webhook_id: webhookId, topic: 'fixture', shop_id: owner.shop });
    expect(result.error?.code).toBe('42501');
    const persisted = await admin
      .from('webhook_event')
      .select('id')
      .eq('shopify_webhook_id', webhookId);
    expect(persisted.error).toBeNull();
    expect(persisted.data).toEqual([]);
  });

  it('does not update a system webhook event', async () => {
    const result = await owner.client
      .from('webhook_event')
      .update({ shop_id: secondShop })
      .eq('id', eventId)
      .select('id');
    expect(result.error).toBeNull();
    expect(result.data).toEqual([]);
    const persisted = await admin
      .from('webhook_event')
      .select('shop_id')
      .eq('id', eventId)
      .single();
    expect(persisted.error).toBeNull();
    expect(persisted.data?.shop_id).toBe(owner.shop);
  });
});
