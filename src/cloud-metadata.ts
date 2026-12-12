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
 * Shell for the agent image. Prints `status=<code>`: an HTTP status when
 * anything answers, `000` when nothing does within five seconds.
 */
export const METADATA_PROBE =
  "curl -s -m 5 -o /dev/null -w 'status=%{http_code}' " +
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
  const code = /status=(\d{3})\b/.exec(out)?.[1];
  if (!code) return 'unknown';
  return code === '000' ? 'silent' : 'answered';
}
