/** Metadata only. The trace never passes request bodies or ordinary headers. */
export function validateTrace(requests) {
  if (
    !requests.some((r) => r.role === 'main') ||
    !requests.some((r) => r.role === 'reviewer')
  )
    throw new Error('Missing main or reviewer request');
  if (requests.length < 3)
    throw new Error(
      `Expected main, reviewer and follow-up requests, got ${requests.length}`,
    );
  if (
    !requests.every(
      (request) =>
        request.method === 'POST' &&
        request.path === '/anthropic/v1/messages?beta=true',
    )
  )
    throw new Error(
      `Unexpected Foundry request metadata: ${JSON.stringify(requests)}`,
    );
  if (!requests.some((request) => request.beta))
    throw new Error('No request carried anthropic-beta');
  return requests;
}
