import { sanitizeSentryClientTransaction } from '@/lib/security/sanitize-sentry-client-transaction';
import { sanitizePostHogEvent, sanitizeSentryEvent } from '@/lib/security/telemetry-sanitize';
import { sanitizeSentryServerTransaction } from '@/lib/security/telemetry-sanitize-server';
import type { CaptureResult } from 'posthog-js';
import { expect, it } from 'vitest';

it('retire les données de requête sensibles des enveloppes de télémétrie', () => {
  const marker = `synthetic-${crypto.randomUUID()}`;
  const url = `https://example.invalid/invitation/accept?token=${marker}`;
  const event = sanitizeSentryEvent({
    request: { url, headers: { referer: url } },
    breadcrumbs: [{ category: 'http', message: url }],
  });
  const server = sanitizeSentryServerTransaction({
    transaction: 'GET /invitation/accept',
    transaction_info: { source: 'route' },
    request: { method: 'GET', url },
    contexts: { trace: { data: { 'http.route': '/invitation/accept', 'url.full': url } } },
  });
  const client = sanitizeSentryClientTransaction({
    transaction: 'pageload /invitation/accept',
    request: { url },
    contexts: { trace: { op: 'pageload' } },
  });
  const posthog = sanitizePostHogEvent({
    event: '$pageview',
    properties: { $current_url: url, $referrer: url },
    $set: { initial_url: url },
    $set_once: { initial_referrer: url },
  } as unknown as CaptureResult);
  expect(server).not.toBeNull();
  for (const result of [event, server, client, posthog])
    expect(JSON.stringify(result)).not.toContain(marker);
});
