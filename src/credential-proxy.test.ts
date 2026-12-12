import { _resetWebToolsForTests } from './web-tools.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
  startCredentialProxy,
  registerProxyCaller,
  revokeProxyCaller,
} from './credential-proxy.js';

const callerToken = 'a'.repeat(64);

function makeRequest(
  port: number,
  options: http.RequestOptions,
  body = '',
): Promise<{
  statusCode: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...options,
        hostname: '127.0.0.1',
        port,
        headers: { 'x-nanoclaw-proxy-token': callerToken, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode!,
            body: Buffer.concat(chunks).toString(),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('credential-proxy', () => {
  let proxyServer: http.Server;
  let upstreamServer: http.Server;
  let proxyPort: number;
  let upstreamPort: number;
  let lastUpstreamHeaders: http.IncomingHttpHeaders;

  beforeEach(async () => {
    lastUpstreamHeaders = {};

    upstreamServer = http.createServer((req, res) => {
      lastUpstreamHeaders = { ...req.headers };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) =>
      upstreamServer.listen(0, '127.0.0.1', resolve),
    );
    upstreamPort = (upstreamServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    revokeProxyCaller(callerToken);
    await new Promise<void>((r) => proxyServer?.close(() => r()));
    await new Promise<void>((r) => upstreamServer?.close(() => r()));
    for (const key of Object.keys(mockEnv)) delete mockEnv[key];
  });

  async function startProxy(env: Record<string, string>): Promise<number> {
    _resetWebToolsForTests();
    registerProxyCaller(callerToken);
    Object.assign(mockEnv, env, {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    });
    proxyServer = await startCredentialProxy(0);
    return (proxyServer.address() as AddressInfo).port;
  }

  it('refuses a web tool request while AGENT_WEB_TOOLS is off, and forwards it when on', async () => {
    const webSearch = JSON.stringify({
      messages: [],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    });
    const post = (port: number) =>
      makeRequest(
        port,
        {
          method: 'POST',
          path: '/v1/messages',
          headers: { 'content-type': 'application/json' },
        },
        webSearch,
      );

    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });
    mockEnv.AGENT_WEB_TOOLS = '1';
    const refused = await post(proxyPort);
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain('web tools are off');
    expect(lastUpstreamHeaders).toEqual({});

    await new Promise<void>((r) => proxyServer.close(() => r()));
    proxyPort = await startProxy({
      ANTHROPIC_API_KEY: 'sk-ant-real-key',
      AGENT_WEB_TOOLS: '1',
    });
    const allowed = await post(proxyPort);
    expect(allowed.statusCode).toBe(200);
    expect(lastUpstreamHeaders['x-api-key']).toBe('sk-ant-real-key');
  });

  it('API-key mode injects x-api-key and strips placeholder', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'placeholder',
        },
      },
      '{}',
    );

    expect(lastUpstreamHeaders['x-api-key']).toBe('sk-ant-real-key');
  });

  it('OAuth mode replaces Authorization when container sends one', async () => {
    proxyPort = await startProxy({
      CLAUDE_CODE_OAUTH_TOKEN: 'real-oauth-token',
    });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/api/oauth/claude_cli/create_api_key',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer placeholder',
        },
      },
      '{}',
    );

    expect(lastUpstreamHeaders['authorization']).toBe(
      'Bearer real-oauth-token',
    );
  });

  it('OAuth mode does not inject Authorization when container omits it', async () => {
    proxyPort = await startProxy({
      CLAUDE_CODE_OAUTH_TOKEN: 'real-oauth-token',
    });

    // Post-exchange: container uses x-api-key only, no Authorization header
    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'temp-key-from-exchange',
        },
      },
      '{}',
    );

    expect(lastUpstreamHeaders['x-api-key']).toBe('temp-key-from-exchange');
    expect(lastUpstreamHeaders['authorization']).toBeUndefined();
  });

  it('strips hop-by-hop headers', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          connection: 'keep-alive',
          'keep-alive': 'timeout=5',
          'transfer-encoding': 'chunked',
        },
      },
      '{}',
    );

    // Proxy strips client hop-by-hop headers. Node's HTTP client may re-add
    // its own Connection header (standard HTTP/1.1 behavior), but the client's
    // custom keep-alive and transfer-encoding must not be forwarded.
    expect(lastUpstreamHeaders['keep-alive']).toBeUndefined();
    expect(lastUpstreamHeaders['transfer-encoding']).toBeUndefined();
  });

  it('returns 502 when upstream is unreachable', async () => {
    registerProxyCaller(callerToken);
    Object.assign(mockEnv, {
      ANTHROPIC_API_KEY: 'sk-ant-real-key',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:59999',
    });
    proxyServer = await startCredentialProxy(0);
    proxyPort = (proxyServer.address() as AddressInfo).port;

    const res = await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
      },
      '{}',
    );

    expect(res.statusCode).toBe(502);
    expect(res.body).toBe('Bad Gateway');
  });

  it('rejects missing and wrong caller tokens without contacting upstream', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });
    for (const token of ['', 'b'.repeat(64)]) {
      const res = await makeRequest(
        proxyPort,
        {
          method: 'POST',
          path: '/v1/messages',
          headers: { 'x-nanoclaw-proxy-token': token },
        },
        '{}',
      );
      expect(res.statusCode).toBe(401);
    }
    expect(lastUpstreamHeaders).toEqual({});
  });

  it('removes caller token before forwarding and revokes it after the run', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });
    expect(
      (
        await makeRequest(
          proxyPort,
          { method: 'POST', path: '/v1/messages' },
          '{}',
        )
      ).statusCode,
    ).toBe(200);
    expect(lastUpstreamHeaders['x-nanoclaw-proxy-token']).toBeUndefined();
    revokeProxyCaller(callerToken);
    expect(
      (
        await makeRequest(
          proxyPort,
          { method: 'POST', path: '/v1/messages' },
          '{}',
        )
      ).statusCode,
    ).toBe(401);
  });

  it('rejects oversized chunked bodies before sending upstream', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });
    const res = await makeRequest(
      proxyPort,
      { method: 'POST', path: '/v1/messages' },
      'x'.repeat(20 * 1024 * 1024 + 1),
    );
    expect(res.statusCode).toBe(413);
    expect(lastUpstreamHeaders).toEqual({});
  });

  it('rejects oversized declared bodies before reading them', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });
    const res = await makeRequest(proxyPort, {
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-length': String(20 * 1024 * 1024 + 1) },
    });
    expect(res.statusCode).toBe(413);
    expect(lastUpstreamHeaders).toEqual({});
  });
});
