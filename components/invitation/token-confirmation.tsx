'use client';

import { Wordmark } from '@/components/wordmark';
import { acceptInvitationTokenAction } from '@/lib/actions/invitations';
import { useTranslations } from 'next-intl';
import { useAction } from 'next-safe-action/hooks';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

export function TokenConfirmation() {
  const t = useTranslations('invitation.accept');
  const router = useRouter();
  const action = useAction(acceptInvitationTokenAction);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    setError(null);
    const result = await action.executeAsync({});
    if (result?.data?.ok) {
      const query = new URLSearchParams({ welcome: result.data.orgName, role: result.data.role });
      router.push(`/tableau?${query.toString()}`);
      return;
    }
    const code = result?.data && !result.data.ok ? result.data.errorCode : 'invalid';
    setError(t(code));
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas px-5 py-12 text-text">
      <section className="w-full max-w-[440px] rounded-lg border border-border bg-surface p-6 text-center shadow-1">
        <div className="mb-6 flex justify-center">
          <Wordmark size="md" />
        </div>
        <h1 className="text-xl font-semibold">{t('title')}</h1>
        {error ? (
          <p className="mt-3 text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <button
          className="mt-6 inline-flex min-h-12 items-center justify-center rounded-md bg-accent px-5 font-medium text-accent-ink"
          disabled={action.isExecuting}
          onClick={accept}
          type="button"
        >
          {action.isExecuting ? t('accepting') : t('accept')}
        </button>
      </section>
    </main>
  );
}
