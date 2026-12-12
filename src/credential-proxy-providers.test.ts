/**
 * Credential proxy: routing by provider, the Foundry credential, the
 * path-prefix token, and the base URL path prefix. Uses local fake upstreams.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';

const mockEnv: Record<string, string> = {};
vi.mock('./env.js', () => ({
  readEnvFile: vi.fn(() => ({ ...mockEnv })),
}));

vi.mock('./logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import {
  isModelCall,
  startCredentialProxy,
  registerProxyCaller,
  revokeProxyCaller,
} from './credential-proxy.js';
import { logger } from './logger.js';
import {
  resetModelProviderState,
  selectProvider,
  setProviderChangeNotifier,
} from './model-provider.js';
import { resetFoundryAuthForTests } from './foundry-auth.js';

const anthropicToken = 'a'.repeat(64);
const foundryToken = 'f'.repeat(64);
const ANTHROPIC_KEY = 'sk-ant-real-key';
const FOUNDRY_KEY = 'foundry-real-key';

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
}

function fakeUpstream(seen: Seen[], status: () => number) {
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url!, headers: { ...req.headers } });
    res.writeHead(status(), { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise<http.Server>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server)),
  );
}

function send(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method: 'POST', path, headers },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      },
    );
    req.on('error', reject);
    req.write('{}');
    req.end();
  });
}

describe('credential-proxy providers', () => {
  let proxy: http.Server;
  let anthropicUpstream: http.Server;
  let foundryUpstream: http.Server;
  let proxyPort: number;
  let anthropicSeen: Seen[];
  let foundrySeen: Seen[];
  let anthropicStatus: number;
  let foundryStatus: number;

  async function start(env: Record<string, string> = {}) {
    Object.assign(
      mockEnv,
      {
        MODEL_PROVIDERS: 'anthropic,foundry',
        ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(anthropicUpstream.address() as AddressInfo).port}`,
        ANTHROPIC_FOUNDRY_BASE_URL: `http://127.0.0.1:${(foundryUpstream.address() as AddressInfo).port}/anthropic`,
        ANTHROPIC_FOUNDRY_API_KEY: FOUNDRY_KEY,
      },
      env,
    );
    if (env.FOUNDRY_AUTH_MODE === 'entra')
      delete mockEnv.ANTHROPIC_FOUNDRY_API_KEY;
    registerProxyCaller(anthropicToken);
    registerProxyCaller(foundryToken, 'foundry');
    proxy = await startCredentialProxy(0);
    proxyPort = (proxy.address() as AddressInfo).port;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    resetModelProviderState();
    anthropicSeen = [];
    foundrySeen = [];
    anthropicStatus = 200;
    foundryStatus = 200;
    anthropicUpstream = await fakeUpstream(
      anthropicSeen,
      () => anthropicStatus,
    );
    foundryUpstream = await fakeUpstream(foundrySeen, () => foundryStatus);
  });

  afterEach(async () => {
    revokeProxyCaller(anthropicToken);
    revokeProxyCaller(foundryToken);
    await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()));
    await new Promise<void>((r) => anthropicUpstream.close(() => r()));
    await new Promise<void>((r) => foundryUpstream.close(() => r()));
    for (const key of Object.keys(mockEnv)) delete mockEnv[key];
    resetModelProviderState();
    resetFoundryAuthForTests();
    vi.unstubAllGlobals();
  });

  it('routes each token to its own upstream with its own credential', async () => {
    await start();
    await send(proxyPort, '/v1/messages', {
      'x-nanoclaw-proxy-token': anthropicToken,
      'x-api-key': 'placeholder',
    });
    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
      'api-key': 'placeholder',
    });
    expect(anthropicSeen).toHaveLength(1);
    expect(anthropicSeen[0].url).toBe('/v1/messages');
    expect(anthropicSeen[0].headers['x-api-key']).toBe(ANTHROPIC_KEY);
    expect(foundrySeen).toHaveLength(1);
    expect(foundrySeen[0].url).toBe('/anthropic/v1/messages');
    expect(foundrySeen[0].headers['api-key']).toBe(FOUNDRY_KEY);
    // Neither upstream ever sees the other's key or the caller token.
    expect(JSON.stringify(anthropicSeen)).not.toContain(FOUNDRY_KEY);
    expect(JSON.stringify(foundrySeen)).not.toContain(ANTHROPIC_KEY);
    expect(JSON.stringify(foundrySeen)).not.toContain(foundryToken);
    expect(JSON.stringify(anthropicSeen)).not.toContain(anthropicToken);
  });

  it('Foundry: the real key replaces the placeholder in the header the caller used', async () => {
    await start();
    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
      'x-api-key': 'placeholder',
    });
    expect(foundrySeen[0].headers['x-api-key']).toBe(FOUNDRY_KEY);
    expect(foundrySeen[0].headers['api-key']).toBeUndefined();

    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
      'api-key': 'placeholder',
    });
    expect(foundrySeen[1].headers['api-key']).toBe(FOUNDRY_KEY);
    expect(foundrySeen[1].headers['x-api-key']).toBeUndefined();
    expect(JSON.stringify(foundrySeen)).not.toContain('placeholder');
  });

  it('Foundry: with no key header from the caller, sets FOUNDRY_KEY_HEADER (default api-key)', async () => {
    await start();
    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
    });
    expect(foundrySeen[0].headers['api-key']).toBe(FOUNDRY_KEY);
    expect(foundrySeen[0].headers['x-api-key']).toBeUndefined();
  });

  it('Foundry: FOUNDRY_KEY_HEADER=x-api-key is used when the caller sent no key header', async () => {
    await start({ FOUNDRY_KEY_HEADER: 'x-api-key' });
    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
    });
    expect(foundrySeen[0].headers['x-api-key']).toBe(FOUNDRY_KEY);
    expect(foundrySeen[0].headers['api-key']).toBeUndefined();
  });

  it('Foundry: an authorization header from the container is dropped', async () => {
    await start();
    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
      authorization: 'Bearer placeholder',
    });
    expect(foundrySeen[0].headers['authorization']).toBeUndefined();
    expect(foundrySeen[0].headers['api-key']).toBe(FOUNDRY_KEY);
  });

  it('Foundry Entra mode fetches a host token and never forwards the container placeholder', async () => {
    const identityFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'host-bearer-token',
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', identityFetch);
    await start({
      FOUNDRY_AUTH_MODE: 'entra',
      FOUNDRY_MANAGED_IDENTITY: '1',
    });
    await send(proxyPort, '/anthropic/v1/messages', {
      'x-nanoclaw-proxy-token': foundryToken,
      authorization: 'Bearer placeholder',
      'api-key': 'placeholder',
    });
    expect(identityFetch).toHaveBeenCalledOnce();
    expect(foundrySeen[0].headers.authorization).toBe(
      'Bearer host-bearer-token',
    );
    expect(foundrySeen[0].headers['api-key']).toBeUndefined();
    expect(JSON.stringify(foundrySeen)).not.toContain('placeholder');
  });

  it('an Entra token failure fails over and names the cause without a credential', async () => {
    const identityFetch = vi
      .fn()
      .mockRejectedValue(new Error('identity unavailable'));
    vi.stubGlobal('fetch', identityFetch);
    await start({
      MODEL_PROVIDERS: 'foundry,anthropic',
      MODEL_FAILOVER_THRESHOLD: '1',
      FOUNDRY_AUTH_MODE: 'entra',
      FOUNDRY_MANAGED_IDENTITY: '1',
    });
    const notify = vi.fn();
    setProviderChangeNotifier(notify);
    expect(selectProvider()).toBe('foundry');
    expect(
      await send(proxyPort, '/anthropic/v1/messages', {
        'x-nanoclaw-proxy-token': foundryToken,
      }),
    ).toBe(502);
    expect(selectProvider()).toBe('anthropic');
    expect(notify.mock.calls[0][0]).toContain('Entra token error');
    expect(JSON.stringify(notify.mock.calls)).not.toContain(
      'identity unavailable',
    );
  });

  it('accepts the token as a path prefix, strips it, and keeps it out of the logs', async () => {
    await start();
    const status = await send(
      proxyPort,
      `/_t/${foundryToken}/anthropic/v1/messages?beta=true`,
      { 'api-key': 'placeholder' },
    );
    expect(status).toBe(200);
    expect(foundrySeen[0].url).toBe('/anthropic/v1/messages?beta=true');
    expect(foundrySeen[0].headers['api-key']).toBe(FOUNDRY_KEY);

    // The Anthropic route takes a path token too.
    expect(await send(proxyPort, `/_t/${anthropicToken}/v1/messages`)).toBe(
      200,
    );
    expect(anthropicSeen[0].url).toBe('/v1/messages');

    for (const fn of [logger.info, logger.warn, logger.error, logger.debug]) {
      const logged = JSON.stringify(vi.mocked(fn).mock.calls);
      expect(logged).not.toContain(foundryToken);
      expect(logged).not.toContain(anthropicToken);
    }
  });

  it('logs the stripped path, never the token, when the upstream is unreachable', async () => {
    await start({
      ANTHROPIC_FOUNDRY_BASE_URL: 'http://127.0.0.1:59998/anthropic',
    });
    const status = await send(
      proxyPort,
      `/_t/${foundryToken}/anthropic/v1/messages`,
    );
    expect(status).toBe(502);
    const logged = JSON.stringify(vi.mocked(logger.error).mock.calls);
    expect(logged).toContain('/anthropic/v1/messages');
    expect(logged).not.toContain(foundryToken);
    expect(logged).not.toContain('/_t/');
  });

  it('an unknown or revoked token still gets 401, in the header or the path', async () => {
    await start();
    const unknown = 'b'.repeat(64);
    expect(
      await send(proxyPort, '/v1/messages', {
        'x-nanoclaw-proxy-token': unknown,
      }),
    ).toBe(401);
    expect(await send(proxyPort, `/_t/${unknown}/anthropic/v1/messages`)).toBe(
      401,
    );
    expect(await send(proxyPort, '/_t/short/anthropic/v1/messages')).toBe(401);
    revokeProxyCaller(foundryToken);
    expect(
      await send(proxyPort, `/_t/${foundryToken}/anthropic/v1/messages`),
    ).toBe(401);
    expect(anthropicSeen).toHaveLength(0);
    expect(foundrySeen).toHaveLength(0);
  });

  it('Anthropic route: joins a path prefix in ANTHROPIC_BASE_URL to the request path', async () => {
    const port = (anthropicUpstream.address() as AddressInfo).port;
    await start({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/gateway/claude/`,
    });
    await send(proxyPort, '/v1/messages?beta=true', {
      'x-nanoclaw-proxy-token': anthropicToken,
    });
    expect(anthropicSeen[0].url).toBe('/gateway/claude/v1/messages?beta=true');
    expect(anthropicSeen[0].headers['x-api-key']).toBe(ANTHROPIC_KEY);
  });

  it('a Foundry token is refused when Foundry is not configured', async () => {
    for (const key of Object.keys(mockEnv)) delete mockEnv[key];
    Object.assign(mockEnv, {
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(anthropicUpstream.address() as AddressInfo).port}`,
    });
    registerProxyCaller(foundryToken, 'foundry');
    proxy = await startCredentialProxy(0);
    proxyPort = (proxy.address() as AddressInfo).port;
    expect(
      await send(proxyPort, '/anthropic/v1/messages', {
        'x-nanoclaw-proxy-token': foundryToken,
      }),
    ).toBe(502);
    expect(anthropicSeen).toHaveLength(0);
  });

  it('a listed provider with missing settings stops the proxy from starting', () => {
    Object.assign(mockEnv, {
      MODEL_PROVIDERS: 'anthropic,foundry',
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    });
    expect(() => startCredentialProxy(0)).toThrow(/lists foundry/);
  });

  it('feeds the breaker: three 5xx answers move the next run to Foundry, with one notice', async () => {
    await start();
    const notify = vi.fn();
    setProviderChangeNotifier(notify);
    expect(selectProvider()).toBe('anthropic');
    anthropicStatus = 529;
    for (let i = 0; i < 3; i++)
      await send(proxyPort, '/v1/messages', {
        'x-nanoclaw-proxy-token': anthropicToken,
      });
    expect(selectProvider()).toBe('foundry');
    expect(selectProvider()).toBe('foundry');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain('anthropic → foundry');
  });

  it('feeds the breaker: a 2xx between failures keeps the provider', async () => {
    await start();
    for (const status of [401, 429, 200, 500, 503]) {
      anthropicStatus = status;
      await send(proxyPort, '/v1/messages', {
        'x-nanoclaw-proxy-token': anthropicToken,
      });
    }
    expect(selectProvider()).toBe('anthropic');
  });

  // Review finding on PR 26: in OAuth mode each new container exchanges its
  // token (2xx) before the model request. That 2xx must not reset the count.
  it('feeds the breaker: a 2xx key exchange between failed model calls does not reset the count', async () => {
    await start();
    for (let i = 0; i < 3; i++) {
      anthropicStatus = 200;
      await send(proxyPort, '/api/oauth/claude_cli/create_api_key', {
        'x-nanoclaw-proxy-token': anthropicToken,
      });
      await send(proxyPort, '/v1/models', {
        'x-nanoclaw-proxy-token': anthropicToken,
      });
      // Token counting answers 2xx while model turns fail: not a model turn.
      await send(proxyPort, '/v1/messages/count_tokens', {
        'x-nanoclaw-proxy-token': anthropicToken,
      });
      anthropicStatus = 529;
      await send(proxyPort, '/v1/messages', {
        'x-nanoclaw-proxy-token': anthropicToken,
      });
    }
    expect(selectProvider()).toBe('foundry');
  });

  it('isModelCall: a POST to v1/messages or v1/complete itself, on any base path', () => {
    for (const path of [
      '/v1/messages',
      '/v1/messages/',
      '/v1/messages?beta=true',
      '/v1/complete',
      '/anthropic/v1/messages',
    ])
      expect(isModelCall('POST', path), path).toBe(true);
    for (const path of [
      '/v1/messages/count_tokens',
      '/v1/messages/batches',
      '/v1/models',
      '/api/oauth/claude_cli/create_api_key',
      '/v1/messages/../models',
    ])
      expect(isModelCall('POST', path), path).toBe(false);
    expect(isModelCall('GET', '/v1/messages')).toBe(false);
    expect(isModelCall(undefined, '/v1/messages')).toBe(false);
  });

  it('feeds the breaker: an unreachable upstream counts as a failure', async () => {
    await start({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:59997' });
    for (let i = 0; i < 3; i++)
      expect(
        await send(proxyPort, '/v1/messages', {
          'x-nanoclaw-proxy-token': anthropicToken,
        }),
      ).toBe(502);
    expect(selectProvider()).toBe('foundry');
  });
});
