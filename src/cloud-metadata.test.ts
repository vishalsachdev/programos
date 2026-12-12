import { describe, expect, it } from 'vitest';

import {
  CLOUD_METADATA_ADDRESS,
  METADATA_PROBE,
  metadataAdvice,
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
