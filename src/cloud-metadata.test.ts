import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

import {
  assertCloudMetadataClosed,
  CLOUD_METADATA_ADDRESS,
  METADATA_PROBE,
  METADATA_STARTUP_LIMIT_MS,
  metadataAdvice,
  metadataAnswers,
  metadataVerdict,
} from './cloud-metadata.js';

// Issue 111: on an Azure VM any process that reaches the metadata address can
// ask for a token of an identity attached to the VM, used by ProgramOS or not.
describe('the cloud metadata check run inside the agent container', () => {
  it('asks the metadata address directly, with a short limit', () => {
    expect(CLOUD_METADATA_ADDRESS).toBe('169.254.169.254');
    expect(METADATA_PROBE).toContain('http://169.254.169.254/');
    expect(METADATA_PROBE).toContain("-H 'Metadata: true'");
    expect(METADATA_PROBE).toMatch(/-m [1-9]\b/);
    expect(METADATA_PROBE).toContain('%{http_code}');
  });

  it('never goes through a proxy Docker passes into the container', () => {
    // A proxy that does not answer would read as "unreachable" while the
    // direct path is open.
    expect(METADATA_PROBE).toContain("--noproxy '*'");
  });

  it('ends the status with a newline, so stderr cannot run into it', () => {
    expect(METADATA_PROBE).toContain("'status=%{http_code}\\n'");
    expect(metadataVerdict('status=400WARNING: the platform differs')).toBe(
      'answered',
    );
    expect(metadataVerdict('status=000WARNING: the platform differs')).toBe(
      'silent',
    );
  });

  it('counts any HTTP answer as reachable, on any cloud', () => {
    for (const code of ['200', '400', '401', '403', '404'])
      expect(metadataVerdict(`status=${code}`)).toBe('answered');
  });

  it('counts only a probe that ran and got no answer as unreachable', () => {
    expect(metadataVerdict('status=000')).toBe('silent');
  });

  it('never reads a probe that did not run as unreachable', () => {
    for (const out of [
      '',
      'sh: 1: curl: not found',
      'status=',
      'status=abc',
      'status=4000',
    ])
      expect(metadataVerdict(out)).toBe('unknown');
  });

  it('gives advice that fits the network in use', () => {
    expect(metadataAdvice('silent', 'open', '')).toBe('');
    const open = metadataAdvice('answered', 'open', '');
    expect(open).toContain('CONTAINER_NETWORK=restricted');
    // Already restricted: say the network does not keep it out, and do not
    // point at a change that was already made.
    const restricted = metadataAdvice('answered', 'restricted', '');
    expect(restricted).not.toContain('Set CONTAINER_NETWORK=restricted');
    expect(restricted).toContain('restricted network');
    expect(restricted).toContain('Do not accept mail');
    expect(
      metadataAdvice('unknown', 'restricted', 'curl: not found'),
    ).toContain('curl: not found');
  });
});

// Owner's decision on issue 111 (option 2): on an open network the host
// probes the address at start-up and refuses to start if anything answers.
describe('the start-up probe on an open network', () => {
  const serve = (answer: boolean) =>
    new Promise<{ port: number; seen: string[]; close: () => void }>(
      (resolve) => {
        const seen: string[] = [];
        const server = http.createServer((req, res) => {
          seen.push(String(req.headers.metadata));
          if (answer) res.writeHead(400).end('{}');
          // else: accept and never answer
        });
        server.listen(0, '127.0.0.1', () =>
          resolve({
            port: (server.address() as AddressInfo).port,
            seen,
            close: () => {
              server.closeAllConnections();
              server.close();
            },
          }),
        );
      },
    );

  it('waits at most one second', () => {
    expect(METADATA_STARTUP_LIMIT_MS).toBe(1000);
  });

  it('counts any HTTP answer, sent with the Azure header and no proxy', async () => {
    vi.stubEnv('http_proxy', 'http://127.0.0.1:9');
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9');
    const stand = await serve(true);
    try {
      expect(
        await metadataAnswers({ host: '127.0.0.1', port: stand.port }),
      ).toBe(true);
      expect(stand.seen).toEqual(['true']);
    } finally {
      stand.close();
      vi.unstubAllEnvs();
    }
  });

  it('counts no answer within the limit, or a closed port, as none', async () => {
    const silent = await serve(false);
    const started = Date.now();
    try {
      expect(
        await metadataAnswers({
          host: '127.0.0.1',
          port: silent.port,
          timeoutMs: 200,
        }),
      ).toBe(false);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      silent.close();
    }
    expect(await metadataAnswers({ host: '127.0.0.1', port: 9 })).toBe(false);
  });

  it('refuses to start on an open network when it answers, and only then', async () => {
    await expect(
      assertCloudMetadataClosed('open', async () => true),
    ).rejects.toThrow(/169\.254\.169\.254.*CONTAINER_NETWORK=restricted/s);
    await expect(
      assertCloudMetadataClosed('open', async () => false),
    ).resolves.toBeUndefined();
    const probe = vi.fn(async () => true);
    await expect(
      assertCloudMetadataClosed('restricted', probe),
    ).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('runs before containers start or channels connect', () => {
    const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    const main = source.slice(source.indexOf('async function main()'));
    const check = main.indexOf('await assertCloudMetadataClosed();');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(main.indexOf('ensureContainerSystemRunning();'));
    expect(check).toBeLessThan(main.indexOf('.connect('));
  });
});
