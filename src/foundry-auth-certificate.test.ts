import { afterEach, describe, expect, it, vi } from 'vitest';

const sign = vi.fn(() => 'signature');
vi.mock('fs', () => ({ readFileSync: vi.fn(() => 'certificate-and-key') }));
vi.mock('crypto', () => ({
  constants: { RSA_PKCS1_PSS_PADDING: 6, RSA_PSS_SALTLEN_DIGEST: -1 },
  createHash: () => ({ update: () => ({ digest: () => 'thumbprint' }) }),
  createSign: () => ({ update: vi.fn(), end: vi.fn(), sign }),
  randomUUID: () => 'test-jti',
  X509Certificate: class {
    raw = Buffer.from('certificate');
  },
}));

import {
  foundryBearerToken,
  resetFoundryAuthForTests,
} from './foundry-auth.js';

describe('Foundry Entra certificate authentication', () => {
  afterEach(() => {
    resetFoundryAuthForTests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('sends a short PS256 certificate assertion instead of a client secret', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'certificate-token',
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      foundryBearerToken({
        mode: 'entra',
        managedIdentity: false,
        tenantId: 'tenant',
        clientId: 'client',
        clientCertificatePath: '/private/cert.pem',
      }),
    ).resolves.toBe('certificate-token');
    const body = fetchMock.mock.calls[0][1].body as URLSearchParams;
    const assertion = body.get('client_assertion')!;
    expect(body.get('client_secret')).toBeNull();
    expect(body.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    expect(
      JSON.parse(Buffer.from(assertion.split('.')[0], 'base64url').toString()),
    ).toMatchObject({ alg: 'PS256', 'x5t#S256': 'thumbprint' });
    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({ padding: 6 }),
      'base64url',
    );
  });
});
