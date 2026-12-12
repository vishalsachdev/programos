/** Metadata only. The trace never passes request bodies or ordinary headers. */
export function validateTrace(requests) {
  const main = requests.findIndex((r) => r.role === 'main');
  const reviewer = requests.findIndex(
    (r, i) => i > main && r.role === 'reviewer',
  );
  if (main < 0 || reviewer < 0)
    throw new Error('Missing main or reviewer request');
  if (!requests.some((r, i) => i > reviewer && r.role === 'main'))
    throw new Error('Expected main, reviewer and follow-up requests in order');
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

// The runner can emit several results. Never combine fields across frames.
export function hasMainResult(output) {
  for (const [, line] of output.matchAll(
    /---NANOCLAW_OUTPUT_START---\n([^\n]+)\n---NANOCLAW_OUTPUT_END---/g,
  )) {
    const { status, result } = JSON.parse(line);
    if (status === 'success' && result === 'MAIN_DONE') return true;
  }
  return false;
}
