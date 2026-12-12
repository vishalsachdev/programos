import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings: Record<string, string> = {};
vi.mock('./env.js', () => ({
  readEnvFile: (keys: string[]) =>
    Object.fromEntries(
      Object.entries(settings).filter(([k]) => keys.includes(k)),
    ),
}));

const managed = {
  MODEL_PROVIDERS: 'foundry',
  ANTHROPIC_FOUNDRY_RESOURCE: 'test-resource',
  FOUNDRY_AUTH_MODE: 'entra',
  FOUNDRY_MANAGED_IDENTITY: '1',
};

async function startupCheck(env: Record<string, string>, network?: string) {
  // A new host resolves its provider list and network only once.
  vi.resetModules();
  vi.stubEnv('CONTAINER_NETWORK', network);
  Object.assign(settings, env);
  const { assertFoundryNetwork } = await import('./model-provider.js');
  return assertFoundryNetwork;
}

beforeEach(() => {
  vi.stubEnv('SENSOR_PROVIDER', undefined);
  vi.stubEnv('BEHAVIOUR_SENSOR_DISABLED', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const key of Object.keys(settings)) delete settings[key];
});

describe('Foundry network at startup', () => {
  const refusal =
    /FOUNDRY_MANAGED_IDENTITY.*CONTAINER_NETWORK=open.*set CONTAINER_NETWORK=restricted/i;

  it('refuses managed identity with an explicitly open network', async () => {
    const check = await startupCheck(
      { ...managed, CONTAINER_NETWORK: 'restricted' },
      'open',
    );
    expect(check).toThrow(refusal);
  });

  it('refuses managed identity when Docker Desktop defaults to open', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    const check = await startupCheck(managed);
    expect(check).toThrow(refusal);
  });

  it('also refuses a managed identity for a backup provider on an open network', async () => {
    const check = await startupCheck({
      ...managed,
      MODEL_PROVIDERS: 'anthropic,foundry',
      ANTHROPIC_API_KEY: 'test',
      FOUNDRY_MANAGED_IDENTITY: 'on',
      FOUNDRY_ENTRA_CLIENT_ID: 'test-id',
      CONTAINER_NETWORK: 'open',
    });
    expect(check).toThrow(refusal);
  });

  it('allows managed identity on a restricted network', async () => {
    const check = await startupCheck(managed, 'restricted');
    expect(check).not.toThrow();
  });

  it.each([
    'FOUNDRY_ENTRA_CLIENT_SECRET',
    'FOUNDRY_ENTRA_CLIENT_CERTIFICATE_PATH',
  ])('allows a service principal with %s on an open network', async (key) => {
    const check = await startupCheck(
      {
        ...managed,
        FOUNDRY_MANAGED_IDENTITY: 'off',
        FOUNDRY_ENTRA_TENANT_ID: 'test-tenant',
        FOUNDRY_ENTRA_CLIENT_ID: 'test-client',
        [key]: 'test',
      },
      'open',
    );
    expect(check).not.toThrow();
  });

  it('allows API-key mode on an open network', async () => {
    const check = await startupCheck(
      {
        MODEL_PROVIDERS: 'foundry',
        ANTHROPIC_FOUNDRY_RESOURCE: 'test-resource',
        ANTHROPIC_FOUNDRY_API_KEY: 'test',
      },
      'open',
    );
    expect(check).not.toThrow();
  });

  it('ignores unused identity settings when Foundry is absent', async () => {
    const check = await startupCheck(
      { ...managed, MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test' },
      'open',
    );
    expect(check).not.toThrow();
  });

  describe('Foundry configured only for the reply sensor', () => {
    const sensor = {
      ...managed,
      MODEL_PROVIDERS: 'anthropic',
      ANTHROPIC_API_KEY: 'test',
      SENSOR_PROVIDER: 'foundry',
    };

    it('refuses managed identity selected by the sensor on an open network', async () => {
      expect(await startupCheck(sensor, 'open')).toThrow(refusal);
    });

    it('honours the process override on Docker Desktop', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('darwin');
      vi.stubEnv('SENSOR_PROVIDER', 'Foundry');
      expect(
        await startupCheck({ ...sensor, SENSOR_PROVIDER: 'anthropic' }),
      ).toThrow(refusal);
    });

    it('allows a restricted network', async () => {
      expect(await startupCheck(sensor, 'restricted')).not.toThrow();
    });

    it('ignores a disabled sensor', async () => {
      vi.stubEnv('BEHAVIOUR_SENSOR_DISABLED', '1');
      expect(await startupCheck(sensor, 'open')).not.toThrow();
    });

    it('ignores Foundry when the process selects Anthropic', async () => {
      vi.stubEnv('SENSOR_PROVIDER', 'anthropic');
      expect(await startupCheck(sensor, 'open')).not.toThrow();
    });

    it('refuses managed identity even when the Foundry resource is missing', async () => {
      expect(
        await startupCheck(
          {
            SENSOR_PROVIDER: 'foundry',
            FOUNDRY_AUTH_MODE: 'entra',
            FOUNDRY_MANAGED_IDENTITY: 'ON',
          },
          'open',
        ),
      ).toThrow(refusal);
    });

    it('refuses a managed identity switch left on with the default auth mode', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('darwin');
      expect(
        await startupCheck({
          SENSOR_PROVIDER: 'foundry',
          ANTHROPIC_FOUNDRY_RESOURCE: 'test-resource',
          FOUNDRY_MANAGED_IDENTITY: '1',
        }),
      ).toThrow(refusal);
    });

    it('allows a sensor API key without a managed identity on an open network', async () => {
      expect(
        await startupCheck(
          {
            SENSOR_PROVIDER: 'foundry',
            ANTHROPIC_FOUNDRY_RESOURCE: 'test-resource',
            ANTHROPIC_FOUNDRY_API_KEY: 'test',
          },
          'open',
        ),
      ).not.toThrow();
    });

    it('keeps incomplete API-key settings a sensor error only', async () => {
      expect(
        await startupCheck({ SENSOR_PROVIDER: 'foundry' }, 'open'),
      ).not.toThrow();
    });
  });

  it('checks before container startup or channel connection', () => {
    const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    const main = source.slice(source.indexOf('async function main()'));
    const check = main.indexOf('assertFoundryNetwork();');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(main.indexOf('ensureContainerSystemRunning();'));
    expect(check).toBeLessThan(main.indexOf('.connect('));
  });
});

it('protects a Graph VM identity even without Foundry or a reply sensor', async () => {
  vi.stubEnv('BEHAVIOUR_SENSOR_DISABLED', '1');
  expect(await startupCheck({ GRAPH_MANAGED_IDENTITY: '1' }, 'open')).toThrow(
    /GRAPH_MANAGED_IDENTITY/,
  );
  expect(
    await startupCheck({ GRAPH_MANAGED_IDENTITY: '1' }, 'restricted'),
  ).not.toThrow();
  vi.stubEnv('GRAPH_MANAGED_IDENTITY', '1');
  expect(await startupCheck({}, 'open')).toThrow(/GRAPH_MANAGED_IDENTITY/);
});
