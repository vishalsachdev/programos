import { describe, expect, it } from 'vitest';

import {
  CLOUD_METADATA_ADDRESS,
  METADATA_PROBE,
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

  it('counts any HTTP answer as reachable, on any cloud', () => {
    for (const code of ['200', '400', '401', '403', '404'])
      expect(metadataVerdict(`status=${code}`)).toBe('answered');
  });

  it('counts only a probe that ran and got no answer as unreachable', () => {
    expect(metadataVerdict('status=000')).toBe('silent');
  });

  it('never reads a probe that did not run as unreachable', () => {
    for (const out of ['', 'sh: 1: curl: not found', 'status=', 'status=abc'])
      expect(metadataVerdict(out)).toBe('unknown');
  });
});
