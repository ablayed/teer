import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSentryConfig } from '@sentry/nextjs/config';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  outputFileTracingRoot: projectRoot,
  outputFileTracingIncludes: {
    '/api/rapport': ['./lib/pdf/fonts/*.ttf'],
  },
  reactStrictMode: true,
  // Environnement de déploiement figé à la compilation, pour que le client Sentry porte le même nom
  // que le serveur (lib/monitoring/sentry-environment.ts).
  env: { NEXT_PUBLIC_SENTRY_BUILD_VERCEL_ENV: process.env.VERCEL_ENV ?? '' },
  webpack(config, { isServer }) {
    // Session Replay hors du bundle client : voir lib/monitoring/sentry-replay-excluded.js.
    if (!isServer) {
      config.resolve.alias['@sentry-internal/replay'] = path.resolve(
        projectRoot,
        'lib/monitoring/sentry-replay-excluded.js',
      );
      config.resolve.alias['@sentry/replay'] = path.resolve(
        projectRoot,
        'lib/monitoring/sentry-replay-excluded.js',
      );
      config.resolve.alias['@sentry/replay-canvas'] = path.resolve(
        projectRoot,
        'lib/monitoring/sentry-replay-excluded.js',
      );
    }
    return config;
  },
  serverExternalPackages: ['@react-pdf/renderer'],
  // NOTE (LOT PERF #4) : on a volontairement REJETÉ `experimental.staleTimes`.
  // Ce réglage est GLOBAL (toutes les routes dynamiques), donc `dynamic: 30` ferait
  // servir, en cross-client, une liste /commandes ou des « Exceptions à traiter »
  // périmées jusqu'à 30s — inacceptable pour un cockpit COD où la fraîcheur cash/ops
  // prime. Le « tap mort / re-clic » de #4 est réglé par le feedback tap, l'indicateur
  // pending et les squelettes loading.tsx — aucun ne sacrifie la fraîcheur. Le prefetch
  // est conservé : il charge du FRAIS (jamais du périmé). Défaut `dynamic: 0` conservé.
  // En-têtes de sécurité communs aux DEUX régimes, posés globalement (y compris sur
  // /api et les assets). Le Content-Security-Policy, lui, est par-requête/par-régime
  // et géré dans `middleware.ts` (nonce pour l'app, statique pour les pages publiques).
  async headers() {
    return [
      {
        // L’exception embarquée ne reçoit pas X-Frame-Options : sa CSP dédiée porte
        // `frame-ancestors` sur les seuls conteneurs Shopify autorisés.
        source: '/((?!shopify/embedded(?:/.*)?$).*)',
        headers: [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
          },
        ],
      },
      ...[
        '/invitation/accept',
        '/connexion',
        '/auth/callback',
        '/mot-de-passe-oublie/:path*',
        '/shopify/claim',
        '/shopify/embedded-link',
        '/shopify/embedded/:path*',
        '/api/shopify/callback',
        '/api/shopify/embedded/:path*',
      ].map((source) => ({
        source,
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      })),
    ];
  },
};

const configWithIntl = withNextIntl(nextConfig);

export default withSentryConfig(configWithIntl, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: !process.env.CI,
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
  disableLogger: true,
  // Code de Replay et de débogage du SDK Sentry retiré du bundle client. Aucune intégration Replay n'est
  // configurée (sentry.client.config.ts) : ces options n'ont aucun effet sur la capture d'erreurs.
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeReplayIframe: true,
    excludeReplayShadowDom: true,
    excludeReplayWorker: true,
  },
});
