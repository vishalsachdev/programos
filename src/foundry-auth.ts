/**
 * Host-side credentials for Microsoft Foundry and Graph intake.
 *
 * Containers receive the same placeholder in either Foundry authentication
 * mode. This module runs only in the host process and caches Entra access
 * tokens until shortly before their reported expiry.
 */
import { logger } from './logger.js';
import {
  constants,
  createHash,
  createSign,
  randomUUID,
  X509Certificate,
} from 'crypto';
import { readFileSync } from 'fs';

export type FoundryAuth =
  | { mode: 'api-key'; apiKey: string }
  | {
      mode: 'entra';
      tenantId?: string;
      clientId?: string;
      clientSecret?: string;
      clientCertificatePath?: string;
      managedIdentity: boolean;
    };

interface CachedToken {
  value: string;
  expiresAt: number;
}

const cached = new Map<string, CachedToken>();
const pending = new Map<string, Promise<string>>();

type Audience = 'https://ai.azure.com' | 'https://graph.microsoft.com';
const IMDS = 'http://169.254.169.254/metadata/identity/oauth2/token';
const TOKEN_TIMEOUT_MS = 10_000;

function cacheKey(auth: FoundryAuth, audience: Audience): string {
  return createHash('sha256')
    .update(JSON.stringify([audience, auth]))
    .digest('hex');
}

async function tokenFetch(
  url: URL | string,
  init: RequestInit,
  key: string,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    // Keep the timeout active until the token body is read.
    return await responseToken(response, key);
  } finally {
    clearTimeout(timer);
  }
}

function tokenExpiry(body: Record<string, unknown>): number {
  const now = Date.now();
  const seconds = Number(body.expires_in);
  if (Number.isFinite(seconds) && seconds > 0) return now + seconds * 1000;
  const epoch = Number(body.expires_on);
  if (Number.isFinite(epoch) && epoch > 0) return epoch * 1000;
  // Microsoft documents an expiry field. Keep a conservative fallback so an
  // incomplete local double cannot make one token live forever.
  return now + 5 * 60 * 1000;
}

async function responseToken(response: Response, key: string): Promise<string> {
  if (!response.ok)
    throw new Error(`Entra token request failed (${response.status})`);
  const body = (await response.json()) as Record<string, unknown>;
  if (
    typeof body.access_token !== 'string' ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(body.access_token)
  )
    throw new Error('Entra token response has no access token');
  cached.set(key, { value: body.access_token, expiresAt: tokenExpiry(body) });
  return body.access_token;
}

async function managedIdentityToken(
  auth: Extract<FoundryAuth, { mode: 'entra' }>,
  key: string,
  audience: Audience,
): Promise<string> {
  const url = new URL(IMDS);
  url.searchParams.set('api-version', '2018-02-01');
  url.searchParams.set('resource', audience);
  if (auth.clientId) url.searchParams.set('client_id', auth.clientId);
  return tokenFetch(
    url,
    { headers: { Metadata: 'true' }, redirect: 'error' },
    key,
  );
}

async function clientCredentialToken(
  auth: Extract<FoundryAuth, { mode: 'entra' }>,
  key: string,
  audience: Audience,
): Promise<string> {
  if (
    !auth.tenantId ||
    !auth.clientId ||
    (!auth.clientSecret && !auth.clientCertificatePath)
  )
    throw new Error(
      'Entra service principal needs FOUNDRY_ENTRA_TENANT_ID, FOUNDRY_ENTRA_CLIENT_ID and FOUNDRY_ENTRA_CLIENT_SECRET or FOUNDRY_ENTRA_CLIENT_CERTIFICATE_PATH',
    );
  const body = new URLSearchParams({
    client_id: auth.clientId,
    grant_type: 'client_credentials',
    scope: audience + '/.default',
  });
  if (auth.clientSecret) body.set('client_secret', auth.clientSecret);
  else {
    const pem = readFileSync(auth.clientCertificatePath!, 'utf8');
    const now = Math.floor(Date.now() / 1000);
    const certificate = new X509Certificate(pem);
    const header = Buffer.from(
      JSON.stringify({
        alg: 'PS256',
        typ: 'JWT',
        'x5t#S256': createHash('sha256')
          .update(certificate.raw)
          .digest('base64url'),
      }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        aud: `https://login.microsoftonline.com/${auth.tenantId}/oauth2/v2.0/token`,
        iss: auth.clientId,
        sub: auth.clientId,
        jti: randomUUID(),
        nbf: now,
        exp: now + 600,
      }),
    ).toString('base64url');
    const signer = createSign('sha256');
    signer.update(`${header}.${payload}`);
    signer.end();
    body.set(
      'client_assertion',
      `${header}.${payload}.${signer.sign(
        {
          key: pem,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        'base64url',
      )}`,
    );
    body.set(
      'client_assertion_type',
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
  }
  return tokenFetch(
    `https://login.microsoftonline.com/${encodeURIComponent(auth.tenantId)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'error',
    },
    key,
  );
}

/** Get the host-only value for a Foundry Authorization: Bearer header. */
export async function foundryBearerToken(auth: FoundryAuth): Promise<string> {
  if (auth.mode === 'api-key') return auth.apiKey;
  return entraToken(auth, 'https://ai.azure.com');
}

export type GraphAuth =
  | { managedIdentity: true; clientId?: string }
  | {
      managedIdentity: false;
      tenantId: string;
      clientId: string;
      clientCertificatePath: string;
    };

export function graphBearerToken(auth: GraphAuth): Promise<string> {
  // Explicit projection: a password is never passed through, even from JS.
  return entraToken(
    {
      mode: 'entra',
      managedIdentity: auth.managedIdentity,
      clientId: auth.clientId,
      ...(!auth.managedIdentity
        ? {
            tenantId: auth.tenantId,
            clientCertificatePath: auth.clientCertificatePath,
          }
        : {}),
    },
    'https://graph.microsoft.com',
  );
}

async function entraToken(
  auth: Extract<FoundryAuth, { mode: 'entra' }>,
  audience: Audience,
): Promise<string> {
  const key = cacheKey(auth, audience);
  const cachedToken = cached.get(key);
  if (cachedToken && cachedToken.expiresAt - Date.now() > 60_000)
    return cachedToken.value;
  if (!pending.has(key)) {
    pending.set(
      key,
      (auth.managedIdentity
        ? managedIdentityToken(auth, key, audience)
        : clientCredentialToken(auth, key, audience)
      ).finally(() => {
        pending.delete(key);
      }),
    );
  }
  // Discard upstream errors, which can contain credentials or response text.
  return pending.get(key)!.catch(() => {
    logger.warn({ audience }, 'Entra token request failed');
    throw new Error('Entra token request failed');
  });
}

/** Tests only. */
export function resetFoundryAuthForTests(): void {
  cached.clear();
  pending.clear();
}
