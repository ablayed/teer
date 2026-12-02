import { middleware } from '@/middleware';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

describe('transport de l’invitation', () => {
  it('retire le jeton de la redirection et le place dans un cookie protégé', () => {
    const token = 'A'.repeat(43);
    const response = middleware(
      new NextRequest(`https://example.invalid/invitation/accept?token=${token}`),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://example.invalid/invitation/accept');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const cookie = response.cookies.get('teer_invitation');
    expect(cookie?.value).toBe(token);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('lax');
    expect(cookie?.path).toBe('/');
  });

  it('refuse les valeurs multiples et efface un éventuel ancien cookie', () => {
    const response = middleware(
      new NextRequest(
        `https://example.invalid/invitation/accept?token=${'A'.repeat(43)}&token=other`,
      ),
    );
    expect(response.headers.get('location')).toBe(
      'https://example.invalid/invitation/accept?error=invalid',
    );
    expect(response.cookies.get('teer_invitation')?.value).toBe('');
  });

  it('exige Secure hors du banc local et limite l’exception au mode test preview', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('E2E_TEST_MODE', '1');
    const token = 'A'.repeat(43);
    const local = middleware(
      new NextRequest(`http://localhost:3000/invitation/accept?token=${token}`),
    );
    const remote = middleware(
      new NextRequest(`http://example.invalid/invitation/accept?token=${token}`),
    );
    expect(local.cookies.get('teer_invitation')?.secure).toBe(false);
    expect(remote.cookies.get('teer_invitation')?.secure).toBe(true);
    vi.stubEnv('E2E_TEST_MODE', '0');
    const noTest = middleware(
      new NextRequest(`http://localhost:3000/invitation/accept?token=${token}`),
    );
    expect(noTest.cookies.get('teer_invitation')?.secure).toBe(true);
  });
});
