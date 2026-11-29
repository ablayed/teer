import type { Database } from '@/lib/supabase/database.types';
import { nullableRpcArg } from '@/lib/supabase/rpc-args';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { isAuthSessionMissingError } from '@supabase/supabase-js';

export const PCD_RECENT_AUTH_MAX_AGE_SECONDS = 15 * 60;
export const PCD_EXPORT_MAX_ROWS = 500;
export const PCD_EXPORT_MAX_BYTES = 5 * 1024 * 1024;

export class PcdAccessControlError extends Error {
  readonly code:
    | 'audit_unavailable'
    | 'quota_exceeded'
    | 'quota_unavailable'
    | 'authentication_unavailable'
    | 'recent_authentication_required';

  constructor(
    code:
      | 'audit_unavailable'
      | 'quota_exceeded'
      | 'quota_unavailable'
      | 'recent_authentication_required'
      | 'authentication_unavailable',
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = 'PcdAccessControlError';
    this.code = code;
  }
}

export function isPcdQuotaShopForbidden(error: unknown): boolean {
  if (
    !(error instanceof PcdAccessControlError) ||
    error.code !== 'quota_unavailable' ||
    !error.cause ||
    typeof error.cause !== 'object'
  )
    return false;
  const cause = error.cause as { code?: unknown; message?: unknown };
  return cause.code === '42501' && cause.message === 'pcd_quota_shop_forbidden';
}

type ServerClient = SupabaseClient<Database>;

export type PcdQuotaAction =
  | 'search'
  | 'generate_export'
  | 'download_export'
  | 'generate_download_authorization'
  | 'external_share';

export async function consumePcdQuota(
  client: ServerClient,
  input: {
    tenantId: string;
    shopId?: string | null;
    actorKind: 'human' | 'service';
    serviceKind?: 'webhook' | 'cron' | 'worker' | 'service_role' | 'shopify_sync' | 'dsar_worker';
    action: PcdQuotaAction;
  },
): Promise<{ currentCount: number; maxCount: number; windowStart: string }> {
  const { data, error } = await client.rpc('consume_pcd_access_quota', {
    p_action: input.action,
    p_actor_kind: input.actorKind,
    p_service_kind: nullableRpcArg(input.serviceKind),
    p_shop_id: nullableRpcArg(input.shopId),
    p_tenant_id: input.tenantId,
  });

  const row = Array.isArray(data) ? data[0] : null;
  if (error || !row) {
    throw new PcdAccessControlError('quota_unavailable', {
      cause: error ?? undefined,
    });
  }

  if (!row.allowed) {
    throw new PcdAccessControlError('quota_exceeded');
  }

  return {
    currentCount: row.current_count,
    maxCount: row.max_count,
    windowStart: row.window_start,
  };
}

export function isRecentAuthentication(
  user: Pick<User, 'last_sign_in_at'>,
  now = new Date(),
): boolean {
  if (!user.last_sign_in_at) {
    return false;
  }

  const lastSignIn = Date.parse(user.last_sign_in_at);
  return (
    Number.isFinite(lastSignIn) &&
    lastSignIn <= now.getTime() &&
    now.getTime() - lastSignIn <= PCD_RECENT_AUTH_MAX_AGE_SECONDS * 1_000
  );
}

export async function requireRecentAuthentication(
  client: ServerClient,
  now = new Date(),
): Promise<User> {
  const {
    data: { user },
    error,
  } = await client.auth.getUser();

  if (error) {
    if (isAuthSessionMissingError(error)) {
      throw new PcdAccessControlError('recent_authentication_required', { cause: error });
    }
    throw new PcdAccessControlError('authentication_unavailable', { cause: error });
  }
  if (!user || !isRecentAuthentication(user, now)) {
    throw new PcdAccessControlError('recent_authentication_required');
  }

  return user;
}

export function assertPcdExportBounds(rowCount: number, byteLength?: number): void {
  if (!Number.isSafeInteger(rowCount) || rowCount < 0 || rowCount > PCD_EXPORT_MAX_ROWS) {
    throw new PcdAccessControlError('quota_exceeded');
  }

  if (
    byteLength !== undefined &&
    (!Number.isSafeInteger(byteLength) || byteLength > PCD_EXPORT_MAX_BYTES)
  ) {
    throw new PcdAccessControlError('quota_exceeded');
  }
}
