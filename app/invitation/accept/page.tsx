import {
  InvitationChooser,
  type PendingInvitation,
} from '@/components/invitation/invitation-chooser';
import { TokenConfirmation } from '@/components/invitation/token-confirmation';
import { Wordmark } from '@/components/wordmark';
import type { Database } from '@/lib/supabase/database.types';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getTranslations } from 'next-intl/server';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

type InvitationAcceptPageProps = {
  searchParams: Promise<{ error?: string }>;
};
type SupabaseServerClient = SupabaseClient<Database>;

// Le retour de connexion ne transporte jamais le jeton dans son URL.
function loginRedirect(): string {
  const params = new URLSearchParams();
  params.set('redirectTo', '/invitation/accept');
  return `/connexion?${params.toString()}`;
}

type InvitationErrorKey = 'expired' | 'email_mismatch' | 'already_has_organization' | 'invalid';

export default async function InvitationAcceptPage({ searchParams }: InvitationAcceptPageProps) {
  const t = await getTranslations('invitation.accept');
  const { error } = await searchParams;
  const token = (await cookies()).get('teer_invitation')?.value;

  const supabase = (await createSupabaseServerClient()) as unknown as SupabaseServerClient;
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // --- Chemin nominal : token présent (lien e-mail / WhatsApp). ---
  if (token) {
    if (!user) {
      redirect(loginRedirect());
    }

    if (!error) {
      return <TokenConfirmation />;
    }
    return (
      <InvitationError
        cta={t('login')}
        href={loginRedirect()}
        message={t(
          ['expired', 'email_mismatch', 'already_has_organization'].includes(error)
            ? (error as InvitationErrorKey)
            : 'invalid',
        )}
        title={t('title')}
      />
    );
  }

  if (error) {
    return (
      <InvitationError
        cta={t('login')}
        href={loginRedirect()}
        message={t('invalid')}
        title={t('title')}
      />
    );
  }

  // --- Mode sans token : liste des invitations en attente. ---
  if (!user) {
    redirect(loginRedirect());
  }

  const { data: pending, error: listError } = await supabase.rpc('list_my_pending_invitations');

  if (listError || !pending || pending.length === 0) {
    return (
      <InvitationError
        cta={t('emptyCta')}
        href="/onboarding"
        message={t('empty')}
        title={t('title')}
      />
    );
  }

  const invitations: PendingInvitation[] = pending.map((invitation) => ({
    id: invitation.id,
    orgName: invitation.org_name,
    role: invitation.role,
  }));

  return <InvitationChooser invitations={invitations} />;
}

function InvitationError({
  cta,
  href,
  message,
  title,
}: {
  cta: string;
  href: string;
  message: string;
  title: string;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas px-5 py-12 text-text">
      <section className="w-full max-w-[440px] rounded-lg border border-border bg-surface p-6 text-center shadow-1">
        <div className="mb-6 flex justify-center">
          <Wordmark size="md" />
        </div>
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="mt-3 text-sm leading-6 text-muted">{message}</p>
        <Link
          className="mt-6 inline-flex min-h-12 items-center justify-center rounded-md bg-accent px-5 font-medium text-accent-ink transition hover:bg-accent-hover"
          href={href}
        >
          {cta}
        </Link>
      </section>
    </main>
  );
}
