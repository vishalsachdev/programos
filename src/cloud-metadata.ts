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
export const CLOUD_METADATA_ADDRESS = '169.254.169.254';

/**
 * Shell for the agent image. Prints `status=<code>` on its own line: an HTTP
 * status when anything answers, `000` when nothing does within five seconds.
 * Never through a proxy: Docker passes the client's proxy settings into new
 * containers, and a proxy that does not answer would look like no route.
 */
export const METADATA_PROBE =
  "curl -s -m 5 --noproxy '*' -o /dev/null -w 'status=%{http_code}\\n' " +
  "-H 'Metadata: true' " +
  `'http://${CLOUD_METADATA_ADDRESS}/metadata/instance?api-version=2021-02-01'`;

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
