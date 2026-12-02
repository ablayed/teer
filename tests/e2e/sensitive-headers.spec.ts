import { expect, test } from '@playwright/test';

for (const path of [
  '/invitation/accept',
  '/connexion',
  '/auth/callback?error=synthetic',
  '/mot-de-passe-oublie',
  '/mot-de-passe-oublie/nouveau',
  '/shopify/claim',
  '/shopify/embedded-link',
  '/api/shopify/callback',
]) {
  test(`les en-têtes protègent la première réponse de ${path}`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.headers()['referrer-policy']).toBe('no-referrer');
    expect(response.headers()['cache-control']).toContain('no-store');
  });
}
