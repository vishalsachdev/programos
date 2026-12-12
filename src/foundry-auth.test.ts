import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  foundryBearerToken,
  resetFoundryAuthForTests,
} from './foundry-auth.js';

describe('Foundry Entra authentication', () => {
  afterEach(() => {
    resetFoundryAuthForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('gets and refreshes a managed-identity token on the host only', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'host-only-token', expires_in: 61 }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'refreshed-token', expires_in: 3600 }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const auth = {
      mode: 'entra' as const,
      managedIdentity: true,
    };
    await expect(foundryBearerToken(auth)).resolves.toBe('host-only-token');
    await expect(foundryBearerToken(auth)).resolves.toBe('host-only-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(foundryBearerToken(auth)).resolves.toBe('refreshed-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      'resource=https%3A%2F%2Fai.azure.com',
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });

  it('does not share cached tokens between different Entra credentials', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'first', expires_in: 3600 }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'second', expires_in: 3600 }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      foundryBearerToken({
        mode: 'entra',
        managedIdentity: false,
        tenantId: 'one',
        clientId: 'client',
        clientSecret: 'one-secret',
      }),
    ).resolves.toBe('first');
    await expect(
      foundryBearerToken({
        mode: 'entra',
        managedIdentity: false,
        tenantId: 'two',
        clientId: 'client',
        clientSecret: 'two-secret',
      }),
    ).resolves.toBe('second');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses client credentials with the Foundry scope', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ access_token: 'service-token', expires_in: 3600 }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      foundryBearerToken({
        mode: 'entra',
        managedIdentity: false,
        tenantId: 'tenant-id',
        clientId: 'client-id',
        clientSecret: 'never-log-this',
      }),
    ).resolves.toBe('service-token');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      'https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token',
    );
    expect((init.body as URLSearchParams).get('scope')).toBe(
      'https://ai.azure.com/.default',
    );
  });

  it('times out a stalled token body and allows a fresh attempt', async () => {
    vi.useFakeTimers();
    const get = vi
      .fn()
      .mockImplementationOnce((_url: URL, init: RequestInit) => ({
        ok: true,
        json: () =>
          new Promise((_resolve, reject) =>
            init.signal!.addEventListener('abort', () =>
              reject(new Error('sensitive provider text')),
            ),
          ),
      }))
      .mockResolvedValueOnce(
        Response.json({ access_token: 'next-token', expires_in: 3600 }),
      );
    vi.stubGlobal('fetch', get);
    const auth = { mode: 'entra' as const, managedIdentity: true };
    const result = foundryBearerToken(auth).catch(
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(10_001);
    expect(get.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await result).toBe('Entra token request failed');
    await expect(foundryBearerToken(auth)).resolves.toBe('next-token');
  });

  it.each(['', 'header\r\nvalue', 'two words'])(
    'rejects malformed bearer values before forwarding (%s)',
    async (token) => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            Response.json({ access_token: token, expires_in: 3600 }),
          ),
      );
      await expect(
        foundryBearerToken({ mode: 'entra', managedIdentity: true }),
      ).rejects.toThrow('Entra token request failed');
    },
  );
});
