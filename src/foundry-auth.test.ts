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

it('keeps Graph tokens separate from Foundry for the same managed identity', async () => {
  const { graphBearerToken } = await import('./foundry-auth.js');
  const mock = vi.fn(async (url: URL) =>
    Response.json({
      access_token:
        url.searchParams.get('resource') === 'https://graph.microsoft.com'
          ? 'graph'
          : 'foundry',
      expires_in: 3600,
    }),
  );
  vi.stubGlobal('fetch', mock);
  try {
    resetFoundryAuthForTests();
    const auth = { mode: 'entra', managedIdentity: true } as const;
    expect(await foundryBearerToken(auth)).toBe('foundry');
    expect(await graphBearerToken(auth)).toBe('graph');
    expect(mock).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    resetFoundryAuthForTests();
  }
});

it('signs a Graph certificate assertion without sending an application password', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { graphBearerToken } = await import('./foundry-auth.js');
  const dir = fs.mkdtempSync(os.tmpdir() + '/graph-cert-');
  try {
    const file = dir + '/test.pem';
    // Ephemeral test key and self-signed certificate, never registered.
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-nodes',
        '-newkey',
        'rsa:2048',
        '-keyout',
        dir + '/key',
        '-out',
        file,
        '-subj',
        '/CN=example.invalid',
        '-days',
        '1',
      ],
      { stdio: 'ignore' },
    );
    fs.appendFileSync(file, fs.readFileSync(dir + '/key'));
    const mock = vi
      .fn()
      .mockResolvedValue(
        Response.json({ access_token: 'graph-only', expires_in: 3600 }),
      );
    vi.stubGlobal('fetch', mock);
    expect(
      await graphBearerToken({
        managedIdentity: false,
        tenantId: 'tenant',
        clientId: 'client',
        clientCertificatePath: file,
      }),
    ).toBe('graph-only');
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(
      'https://login.microsoftonline.com/tenant/oauth2/v2.0/token',
    );
    expect(init.body.get('scope')).toBe('https://graph.microsoft.com/.default');
    expect(init.body.has('client_secret')).toBe(false);
    const assertion = init.body.get('client_assertion').split('.');
    expect(
      JSON.parse(Buffer.from(assertion[1], 'base64url').toString()),
    ).toMatchObject({ aud: url, iss: 'client', sub: 'client' });
    const { verify, constants } = await import('node:crypto');
    expect(
      verify(
        'sha256',
        Buffer.from(assertion.slice(0, 2).join('.')),
        {
          key: fs.readFileSync(file),
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: 32,
        },
        Buffer.from(assertion[2], 'base64url'),
      ),
    ).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    resetFoundryAuthForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
