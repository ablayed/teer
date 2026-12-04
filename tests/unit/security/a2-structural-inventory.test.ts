import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeScopeHelpers,
  analyzeSource,
  assertPendingSurfacesAreReviewed,
  structuralAuthorization,
} from '../../../scripts/a2-structural-inventory.mjs';

describe('A2 structural authorization inventory', () => {
  it('distinguishes requireRole membership and role from explicit shop scoping', () => {
    const [action] = analyzeSource(
      `
      'use server';
      import { requireRole } from '@/lib/actions/safe-action';
      export const updateRecord = requireRole('owner', 'manager').action(async ({ parsedInput, ctx }) => {
        return ctx.supabase.from('orders').update({ note: parsedInput.note }).eq('merchant_account_id', ctx.member.merchantAccountId);
      });
    `,
      'lib/actions/example.ts',
    );

    expect(action.wrapper).toBe('requireRole');
    expect(action.allowedRoles).toEqual(['owner', 'manager']);
    expect(structuralAuthorization(action)).toMatchObject({
      access: 'membership-and-role',
      resourceScope: 'query-filter-evidence',
    });
    expect(action.trustedScopeFilters).toHaveLength(1);
  });

  it('does not mistake requireRole or an input shop id for resource isolation', () => {
    const [action] = analyzeSource(
      `
      'use server';
      import { requireRole } from '@/lib/actions/safe-action';
      export const readRecord = requireRole('owner').action(async ({ parsedInput, ctx }) =>
        ctx.supabase.from('orders').select('*').eq('id', parsedInput.orderId));
    `,
      'lib/actions/example.ts',
    );

    expect(action.wrapper).toBe('requireRole');
    expect(action.trustedScopeFilters).toEqual([]);
    expect(structuralAuthorization(action)).toMatchObject({
      access: 'membership-and-role',
      resourceScope: 'unverified',
      shopScope: 'unverified',
    });
  });

  it('requires shop scope to come from a server-derived accessible-shop context', () => {
    const [action] = analyzeSource(
      `
      'use server';
      import { requireRole } from '@/lib/actions/safe-action';
      import { getRequestStoreId } from '@/lib/workspace/store';
      export const readRecord = requireRole('owner', 'manager').action(async ({ ctx }) => {
        const shopId = await getRequestStoreId();
        return ctx.supabase.from('orders').select('*').eq('shop_id', shopId);
      });
    `,
      'lib/actions/example.ts',
    );

    expect(action.trustedScopeFilters).toEqual([{ kind: 'eq', column: 'shop_id', line: 7 }]);
    expect(structuralAuthorization(action).shopScope).toBe('trusted-accessible-shop-source');
  });

  it('keeps actionClient, authActionClient and unwrapped exports distinct', () => {
    const actions = analyzeSource(
      `
      'use server';
      import { actionClient, authActionClient } from '@/lib/actions/safe-action';
      export const signIn = actionClient.action(async () => ({ ok: true }));
      export const readOwnData = authActionClient.action(async ({ ctx }) => ctx.user.id);
      export async function unguarded() { return 'data'; }
    `,
      'lib/actions/auth.ts',
    );

    expect(actions.map(({ name, wrapper }) => [name, wrapper])).toEqual([
      ['signIn', 'actionClient'],
      ['readOwnData', 'authActionClient'],
      ['unguarded', 'unwrapped'],
    ]);
    expect(structuralAuthorization(actions[0]).access).toBe('public-auth-flow');
    expect(structuralAuthorization(actions[1]).access).toBe('authenticated');
    expect(structuralAuthorization(actions[2]).access).toBe('unverified');
  });

  it('inventories HTTP route handlers and privileged service-role operations', () => {
    const [route] = analyzeSource(
      `
      import { createSupabaseAdminClient } from '@/lib/supabase/admin';
      export async function POST(request: Request) {
        if (!verifyWebhookHmac(request)) return new Response(null, { status: 401 });
        return createSupabaseAdminClient().from('events').insert({ id: 'synthetic' });
      }
      export const runtime = 'nodejs';
    `,
      'app/api/webhooks/route.ts',
    );

    expect(route.id).toBe('app/api/webhooks/route.ts#POST');
    expect(structuralAuthorization(route)).toMatchObject({
      access: 'route-gate:verifyWebhookHmac',
    });
    expect(structuralAuthorization(route).privilegedOperations).toContain(
      'createSupabaseAdminClient',
    );
  });

  it('fails closed in its evidence model for unprotected surfaces', () => {
    const [route] = analyzeSource(
      'export async function POST() { return Response.json({ ok: true }); }',
      'app/api/open/route.ts',
    );
    expect(structuralAuthorization(route)).toEqual({
      access: 'unverified',
      resourceScope: 'unverified',
      tenantScope: 'unverified',
      shopScope: 'unverified',
      privilegedOperations: [],
    });
  });

  it('blocks newly introduced unqualified surfaces while preserving reviewed legacy debt', () => {
    const [legacy, introduced] = analyzeSource(
      `
      'use server';
      export async function legacyPending() { return 'legacy'; }
      export async function newPending() { return 'new'; }
    `,
      'lib/actions/example.ts',
    ).map((surface) => ({ ...surface, status: 'PENDING' }));

    expect(assertPendingSurfacesAreReviewed([legacy], [legacy.id])).toEqual({
      pendingCount: 1,
      unreviewed: [],
    });
    expect(() => assertPendingSurfacesAreReviewed([legacy, introduced], [legacy.id])).toThrow(
      /newPending/,
    );
    expect(() => assertPendingSurfacesAreReviewed([legacy], [legacy.id, introduced.id])).toThrow(
      /no longer PENDING/,
    );
    expect(() => assertPendingSurfacesAreReviewed([legacy], [legacy.id, legacy.id])).toThrow(
      /duplicate/,
    );
    const invalidBaseline = ['invalid', 1] as unknown as string[];
    expect(() => assertPendingSurfacesAreReviewed([legacy], invalidBaseline)).toThrow(
      /array of surface IDs/,
    );
  });

  it('fingerprints authorization primitives so changes to requireRole cannot bypass CI review', () => {
    const root = mkdtempSync(join(tmpdir(), 'a2-authorization-helper-'));
    const actionsDirectory = join(root, 'lib', 'actions');
    mkdirSync(actionsDirectory, { recursive: true });
    writeFileSync(
      join(actionsDirectory, 'safe-action.ts'),
      `export const actionClient = {};
       export const authActionClient = {};
       export function requireRole() { return 'synthetic'; }`,
    );

    try {
      expect(analyzeScopeHelpers(root).map(({ id }) => id)).toEqual([
        'lib/actions/safe-action.ts#actionClient',
        'lib/actions/safe-action.ts#authActionClient',
        'lib/actions/safe-action.ts#requireRole',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
