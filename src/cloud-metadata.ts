/**
 * The cloud metadata address, checked from inside the agent container by
 * scripts/check-container-egress.ts (issue 111).
 *
 * On an Azure VM any process that reaches this address can ask for a token
 * of an identity attached to the VM, whether or not ProgramOS is set to use
 * it ("open to all processes on the VM": Microsoft Learn, Azure Instance
 * Metadata Service). AWS, Google Cloud and Oracle serve instance metadata on
 * the same address. The host's start-up check reads settings only and cannot
 * see such an identity, so the container network must keep it out of reach.
 */
import http from 'http';

import {
  containerNetworkMode,
  type ContainerNetworkMode,
} from './container-runtime.js';

export const CLOUD_METADATA_ADDRESS = '169.254.169.254';
const METADATA_PATH = '/metadata/instance?api-version=2021-02-01';

/**
 * Shell for the agent image. Prints `status=<code>` on its own line: an HTTP
 * status when anything answers, `000` when nothing does within five seconds.
 * Never through a proxy: Docker passes the client's proxy settings into new
 * containers, and a proxy that does not answer would look like no route.
 */
export const METADATA_PROBE =
  "curl -s -m 5 --noproxy '*' -o /dev/null -w 'status=%{http_code}\\n' " +
  "-H 'Metadata: true' " +
  `'http://${CLOUD_METADATA_ADDRESS}${METADATA_PATH}'`;

/**
 * `answered`: some metadata service is reachable (any HTTP status counts;
 * other clouds refuse the Azure header but still answer). `silent`: the probe
 * ran and nothing answered. `unknown`: the probe did not run, which must never
 * pass as unreachable.
 */
export function metadataVerdict(
  out: string,
): 'answered' | 'silent' | 'unknown' {
  const code = /status=(\d{3})(?!\d)/.exec(out)?.[1];
  if (!code) return 'unknown';
  return code === '000' ? 'silent' : 'answered';
}

/** What the first-start check tells the operator, by verdict and network. */
export function metadataAdvice(
  verdict: 'answered' | 'silent' | 'unknown',
  mode: 'open' | 'restricted',
  out: string,
): string {
  if (verdict === 'silent') return '';
  if (verdict === 'unknown')
    return `The check did not run: ${out || 'no output'}`;
  if (mode === 'open')
    return 'A cloud metadata service answers. On Azure it gives a token for any identity attached to the VM, even one ProgramOS does not use. Set CONTAINER_NETWORK=restricted, restart the host and run this check again.';
  return 'A cloud metadata service answers even on the restricted network: on this machine it does not keep the container from the address. Do not accept mail. Block container traffic to the address on the host, run this check again, and report it (issue 111).';
}

/**
 * Owner's decision on issue 111 (option 2): on an open network the host asks
 * the address itself at start-up and waits this long at most. Off-cloud it
 * can use the whole limit at each start (measured on a Mac, 2026-12-12).
 */
export const METADATA_STARTUP_LIMIT_MS = 1000;

/**
 * True when anything gives an HTTP answer at the metadata address within the
 * limit. Node's http module reads no proxy settings, so this asks the address
 * itself. A connection that never answers, a refusal or no route is false.
 */
export function metadataAnswers({
  host = CLOUD_METADATA_ADDRESS,
  port = 80,
  timeoutMs = METADATA_STARTUP_LIMIT_MS,
}: {
  host?: string;
  port?: number;
  timeoutMs?: number;
} = {}): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(answered);
    };
    const req = http.request(
      {
        host,
        port,
        path: METADATA_PATH,
        headers: { Metadata: 'true' },
        agent: false,
      },
      (res) => {
        res.resume();
        finish(true);
      },
    );
    const timer = setTimeout(() => finish(false), timeoutMs);
    req.on('error', () => finish(false));
    req.end();
  });
}

/**
 * Stops the start on an open container network when a cloud metadata service
 * answers: on Azure it gives a token for any identity attached to the VM,
 * even one ProgramOS is not set to use. The restricted network is not probed.
 */
export async function assertCloudMetadataClosed(
  mode: ContainerNetworkMode = containerNetworkMode(),
  answers: () => Promise<boolean> = () => metadataAnswers(),
): Promise<void> {
  if (mode !== 'open') return;
  if (await answers())
    throw new Error(
      `A cloud metadata service answers at ${CLOUD_METADATA_ADDRESS}, and the container network is open. ` +
        'On a cloud VM it gives a token for any identity attached to the machine to any container. ' +
        'Set CONTAINER_NETWORK=restricted.',
    );
}
