'use server';

import { authActionClient } from '@/lib/actions/safe-action';
import { getMerchantAccountById } from '@/lib/merchant/member-account';
import type { Database } from '@/lib/supabase/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { z } from 'zod';

type SupabaseServerClient = SupabaseClient<Database>;

const acceptPendingSchema = z.object({
  invitationId: z.string().uuid(),
});

// Codes d'erreur alignés sur les exceptions levées par la RPC SECURITY DEFINER
// accept_pending_invitation_by_email (migrations 0073/0074).
type AcceptInvitationErrorCode =
  | 'already_has_organization'
  | 'expired'
  | 'email_mismatch'
  | 'invalid';

function mapInvitationError(message: string | undefined): AcceptInvitationErrorCode {
  if (message?.includes('already_has_organization')) {
    return 'already_has_organization';
  }

  if (message?.includes('expired_invitation')) {
    return 'expired';
  }

  if (message?.includes('email_mismatch')) {
    return 'email_mismatch';
  }

  return 'invalid';
}

export const acceptInvitationTokenAction = authActionClient
  .metadata({ actionName: 'invitation.accept_token', section: 'invitation' })
  .inputSchema(z.object({}))
  .action(async ({ ctx }) => {
    const cookieStore = await cookies();
    const token = cookieStore.get('teer_invitation')?.value;
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return { ok: false as const, errorCode: 'invalid' as const };
    }
    const supabase = ctx.supabase as unknown as SupabaseServerClient;
    const { data, error } = await supabase.rpc('accept_invitation', { p_token: token });
    if (error) return { ok: false as const, errorCode: mapInvitationError(error.message) };
    cookieStore.set('teer_invitation', '', {
      path: '/',
      maxAge: 0,
      httpOnly: true,
    });
    const payload = (data ?? {}) as { merchant_account_id?: string; role?: string };
    const account = payload.merchant_account_id
      ? await getMerchantAccountById(payload.merchant_account_id)
      : null;
    return { ok: true as const, orgName: account?.name ?? '', role: payload.role ?? '' };
  });

// Accepte une invitation déjà rattachée à l'e-mail du compte connecté (pas de
// token clair). La RPC est SECURITY DEFINER et lit auth.uid() : on l'appelle
// donc via ctx.supabase (client cookie respectant la session), jamais via le
// service-role qui aurait auth.uid() NULL → not_authenticated.
export const acceptPendingInvitationAction = authActionClient
  .metadata({ actionName: 'invitation.accept_pending', section: 'invitation' })
  .inputSchema(acceptPendingSchema)
  .action(async ({ ctx, parsedInput }) => {
    const supabase = ctx.supabase as unknown as SupabaseServerClient;
    const { data, error } = await supabase.rpc('accept_pending_invitation_by_email', {
      p_invitation_id: parsedInput.invitationId,
    });

    if (error) {
      return { ok: false as const, errorCode: mapInvitationError(error.message) };
    }

    const payload = (data ?? {}) as { role?: string };

    return { ok: true as const, role: payload.role ?? null };
  });
