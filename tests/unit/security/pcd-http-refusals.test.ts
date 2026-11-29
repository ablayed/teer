import { writePcdAccessAudit } from '@/lib/security/pcd-access-audit';
import { consumePcdQuota } from '@/lib/security/pcd-access-controls';
import type { Database } from '@/lib/supabase/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AuthSessionMissingError } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  getUser: vi.fn(),
  download: vi.fn(),
  search: vi.fn(),
}));

vi.mock('@/lib/actions/orders', () => ({ getOrdersPageData: state.search }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => client,
}));
vi.mock('@/lib/shopify/dsar', async () => {
  const actual = await vi.importActual<typeof import('@/lib/shopify/dsar')>('@/lib/shopify/dsar');
  return {
    ...actual,
    downloadPrivateDsarArtifactAtPath: state.download,
    createStorageAdminClient: () => ({}),
  };
});

import { GET as searchGet, POST as searchPost } from '@/app/api/orders/search/route';
import { GET as downloadGet } from '@/app/api/shopify/dsar/[artifactId]/download/route';
import { GET as issueGet } from '@/app/api/shopify/dsar/[artifactId]/route';

const tenant = '00000000-0000-4000-8000-000000000001';
const shop = '00000000-0000-4000-8000-000000000002';
const artifact = '00000000-0000-4000-8000-000000000003';
const client = {
  rpc: state.rpc,
  auth: { getUser: state.getUser },
  from: () => ({
    select: () => ({
      eq: () => ({
        limit: () => ({
          maybeSingle: async () => ({
            data: { merchant_account_id: tenant, role: 'owner' },
            error: null,
          }),
        }),
      }),
    }),
  }),
} as unknown as SupabaseClient<Database>;
const request = () =>
  new Request(`http://localhost/api/shopify/dsar/${artifact}?shop_id=${shop}`, {
    headers: { 'x-teer-dsar-download-token': 'synthetic-token' },
  });
const params = { params: Promise.resolve({ artifactId: artifact }) };
const quotaRow = [
  { allowed: true, current_count: 1, max_count: 10, window_start: '2026-01-01T00:00:00Z' },
];
const auditInput = {
  tenantId: tenant,
  shopId: shop,
  actorKind: 'human',
  action: 'list_access',
  dataCategory: 'customer_identity',
  purpose: 'order_fulfillment',
  outcome: 'succeeded',
  resourceType: 'order',
  surface: 'server_action',
} as const;
const searchUrl = `http://localhost/api/orders/search?dateFrom=2026-01-01T00:00:00.000Z&dateTo=2026-01-02T00:00:00.000Z&shopId=${shop}`;

beforeEach(() => {
  vi.resetAllMocks();
  state.getUser.mockResolvedValue({
    data: { user: { id: 'user-a', last_sign_in_at: new Date().toISOString() } },
    error: null,
  });
  state.rpc.mockImplementation(async (name: string) => {
    if (name === 'consume_pcd_access_quota') return { data: quotaRow, error: null };
    if (name === 'issue_shopify_dsar_download_authorization')
      return {
        data: [{ download_token: 'synthetic-token', expires_at: '2026-01-01T00:00:00Z' }],
        error: null,
      };
    if (name === 'consume_shopify_dsar_download_authorization')
      return {
        data: [
          {
            authorization_id: 'fixture',
            storage_bucket: 'fixture',
            storage_path: 'fixture',
            byte_size: 1,
          },
        ],
        error: null,
      };
    return { data: 'audit-id', error: null, status: 200 };
  });
  state.download.mockResolvedValue('synthetic-artifact');
  state.search.mockImplementation(async () => {
    await writePcdAccessAudit(client, auditInput);
    return { orders: ['permitted'] };
  });
});

describe('PCD HTTP contracts through the real wrappers', () => {
  it.each([searchGet, searchPost])(
    'refuses foreign shop from audit guard without returning orders',
    async (handler) => {
      state.rpc.mockResolvedValue({
        data: null,
        error: { code: '42501', message: 'pcd_access_audit_shop_forbidden' },
        status: 403,
      });
      const req =
        handler === searchGet
          ? new Request(searchUrl)
          : new Request(searchUrl, {
              method: 'POST',
              body: JSON.stringify({
                dateFrom: '2026-01-01T00:00:00.000Z',
                dateTo: '2026-01-02T00:00:00.000Z',
                shopId: shop,
                q: '',
                view: 'toutes',
              }),
            });
      const response = await handler(req);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'forbidden' });
    },
  );

  it.each([issueGet, downloadGet])(
    'refuses a foreign shop at quota without issuing or consuming DSAR authorization',
    async (handler) => {
      state.rpc.mockImplementation(async (name: string) =>
        name === 'consume_pcd_access_quota'
          ? { data: null, error: { code: '42501', message: 'pcd_quota_shop_forbidden' } }
          : { data: null, error: { code: '42501', message: 'pcd_access_audit_shop_forbidden' } },
      );
      const response = await handler(request(), params);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'artifact_unavailable' });
      expect(state.rpc).not.toHaveBeenCalledWith(
        'issue_shopify_dsar_download_authorization',
        expect.anything(),
      );
      expect(state.rpc).not.toHaveBeenCalledWith(
        'consume_shopify_dsar_download_authorization',
        expect.anything(),
      );
      expect(state.download).not.toHaveBeenCalled();
      expect(state.rpc).toHaveBeenCalledWith(
        'log_pcd_access_event',
        expect.objectContaining({ p_outcome: 'denied' }),
      );
    },
  );

  it.each([issueGet, downloadGet])(
    'returns 503 for technical privilege errors and preserves one-shot authorization',
    async (handler) => {
      state.rpc.mockImplementation(async (name: string) =>
        name === 'consume_pcd_access_quota'
          ? {
              data: null,
              error: {
                code: '42501',
                message: 'permission denied for function consume_pcd_access_quota',
              },
            }
          : { data: 'audit-id', error: null },
      );
      const response = await handler(request(), params);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'control_unavailable' });
      expect(state.rpc).not.toHaveBeenCalledWith(
        'issue_shopify_dsar_download_authorization',
        expect.anything(),
      );
      expect(state.rpc).not.toHaveBeenCalledWith(
        'consume_shopify_dsar_download_authorization',
        expect.anything(),
      );
      expect(state.download).not.toHaveBeenCalled();
    },
  );

  it.each([issueGet, downloadGet])(
    'returns 503 when the initial authentication service fails',
    async (handler) => {
      state.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'timeout' } });
      const response = await handler(request(), params);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'control_unavailable' });
      expect(state.rpc).not.toHaveBeenCalled();
      expect(state.rpc).not.toHaveBeenCalledWith(
        'consume_shopify_dsar_download_authorization',
        expect.anything(),
      );
    },
  );

  it.each([issueGet, downloadGet])(
    'returns 401 for an absent authentication session',
    async (handler) => {
      state.getUser.mockResolvedValueOnce({
        data: { user: null },
        error: new AuthSessionMissingError(),
      });
      expect((await handler(request(), params)).status).toBe(401);
      expect(state.rpc).not.toHaveBeenCalled();
    },
  );

  it('maps the named quota denial on search to 403 while unknown RPC errors remain 503', async () => {
    state.search.mockImplementation(async () =>
      consumePcdQuota(client, {
        tenantId: tenant,
        shopId: shop,
        actorKind: 'human',
        action: 'search',
      }),
    );
    state.rpc.mockResolvedValueOnce({
      data: null,
      error: { code: '42501', message: 'pcd_quota_shop_forbidden' },
    });
    expect((await searchGet(new Request(searchUrl))).status).toBe(403);
    state.rpc.mockResolvedValueOnce({
      data: null,
      error: { code: '08006', message: 'connection failure' },
    });
    expect((await searchGet(new Request(searchUrl))).status).toBe(503);
    state.rpc.mockResolvedValueOnce({ data: [{ ...quotaRow[0], allowed: false }], error: null });
    expect((await searchGet(new Request(searchUrl))).status).toBe(429);
  });

  it.each([issueGet, downloadGet])(
    'preserves 429 and 401, and keeps unknown failures at 503',
    async (handler) => {
      state.rpc.mockImplementation(async (name: string) =>
        name === 'consume_pcd_access_quota'
          ? { data: [{ ...quotaRow[0], allowed: false }], error: null }
          : { data: 'audit-id', error: null },
      );
      expect((await handler(request(), params)).status).toBe(429);
      state.getUser
        .mockResolvedValueOnce({ data: { user: { id: 'user-a' } }, error: null })
        .mockResolvedValueOnce({
          data: { user: { id: 'user-a', last_sign_in_at: '2020-01-01T00:00:00Z' } },
          error: null,
        });
      expect((await handler(request(), params)).status).toBe(401);
      state.getUser
        .mockResolvedValueOnce({ data: { user: { id: 'user-a' } }, error: null })
        .mockResolvedValueOnce({ data: { user: null }, error: { message: 'timeout' } });
      expect((await handler(request(), params)).status).toBe(503);
      expect(state.rpc).not.toHaveBeenCalledWith(
        'consume_shopify_dsar_download_authorization',
        expect.anything(),
      );
      expect(state.download).not.toHaveBeenCalled();
    },
  );

  it('preserves successful authorized issue and one-shot download', async () => {
    expect((await searchGet(new Request(searchUrl))).status).toBe(200);
    expect((await issueGet(request(), params)).status).toBe(200);
    const response = await downloadGet(request(), params);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('synthetic-artifact');
    expect(
      state.rpc.mock.calls.filter(
        ([name]) => name === 'consume_shopify_dsar_download_authorization',
      ),
    ).toHaveLength(1);
    expect(state.download).toHaveBeenCalledTimes(1);
  });

  it('does not return an artifact when storage fails after the one-shot authorization', async () => {
    state.download.mockRejectedValueOnce(new Error('storage timeout'));
    const response = await downloadGet(request(), params);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'control_unavailable' });
    expect(
      state.rpc.mock.calls.filter(
        ([name]) => name === 'consume_shopify_dsar_download_authorization',
      ),
    ).toHaveLength(1);
  });

  it.each([
    [issueGet, 'issue_shopify_dsar_download_authorization'],
    [downloadGet, 'consume_shopify_dsar_download_authorization'],
  ] as const)(
    'distinguishes a DSAR RPC denial from a technical failure',
    async (handler, operation) => {
      for (const [error, status] of [
        [{ code: '42501', message: 'dsar_download_authorization_forbidden' }, 404],
        [{ code: '42501', message: 'permission denied for function' }, 503],
        [{ code: '08006', message: 'connection failure' }, 503],
      ] as const) {
        state.rpc.mockImplementation(async (name: string) => {
          if (name === 'consume_pcd_access_quota') return { data: quotaRow, error: null };
          if (name === operation) return { data: null, error };
          return { data: 'audit-id', error: null };
        });
        const response = await handler(request(), params);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({
          error: status === 404 ? 'artifact_unavailable' : 'control_unavailable',
        });
        expect(state.download).not.toHaveBeenCalled();
      }
    },
  );

  it('retains the technical cause and does not equate 42501 with a business denial', async () => {
    const error = {
      code: '42501',
      message: 'permission denied for function consume_pcd_access_quota',
    };
    state.rpc.mockResolvedValue({ data: null, error });
    await expect(
      consumePcdQuota(client, {
        tenantId: tenant,
        shopId: shop,
        actorKind: 'human',
        action: 'search',
      }),
    ).rejects.toMatchObject({ code: 'quota_unavailable', cause: error });
    state.search.mockImplementation(async () => {
      await writePcdAccessAudit(client, auditInput);
    });
    const response = await searchGet(new Request(searchUrl));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'audit_unavailable' });
  });
});
