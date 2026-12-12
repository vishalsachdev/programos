import assert from 'node:assert/strict';
import test from 'node:test';
import { validateTrace } from './foundry-compatibility-metadata.mjs';

const recorded = [
  {
    method: 'POST',
    path: '/anthropic/v1/messages?beta=true',
    beta: 'claude-code-20250219',
    toolTypes: ['custom'],
  },
  {
    method: 'POST',
    path: '/anthropic/v1/messages?beta=true',
    beta: 'claude-code-20250219',
    toolTypes: [],
  },
  {
    method: 'POST',
    path: '/anthropic/v1/messages?beta=true',
    beta: 'claude-code-20250219',
    toolTypes: [],
  },
];

recorded[0].role = 'main';
recorded[1].role = 'reviewer';
recorded[2].role = 'main';

test('accepts main, reviewer and follow-up requests', () => {
  assert.deepEqual(validateTrace(recorded), recorded);
});

test('refuses an incomplete trace or a route outside the Messages API', () => {
  assert.throws(
    () => validateTrace(recorded.slice(0, 2)),
    /main, reviewer and follow-up/,
  );
  assert.throws(
    () =>
      validateTrace([
        { ...recorded[0], path: '/anthropic/v1/models' },
        ...recorded.slice(1),
      ]),
    /Unexpected Foundry request metadata/,
  );
});

test('three retries do not prove the gate reviewer ran', () => {
  assert.throws(
    () => validateTrace(recorded.map((row) => ({ ...row, role: 'main' }))),
    /reviewer/,
  );
});

test(
  'the local probe captures both the main request and the reviewer',
  { timeout: 60000 },
  async () => {
    const { promisify } = await import('node:util');
    const { execFile } = await import('node:child_process');
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [new URL('./foundry-compatibility-trace.mjs', import.meta.url).pathname],
      { timeout: 55000 },
    );
    const { requests } = JSON.parse(stdout);
    assert.ok(requests.some((row) => row.role === 'main'));
    assert.ok(requests.some((row) => row.role === 'reviewer'));
    assert.ok(
      !requests.some(
        (r) =>
          r.clientTools.includes('WebSearch') ||
          r.clientTools.includes('WebFetch'),
      ),
    );
    assert.ok(
      !stdout.includes('placeholder') && !stdout.includes('local-only-key'),
    );
  },
);

test(
  'reports requests seen by the proxy, including the web tool switch',
  { timeout: 60000 },
  async () => {
    const { promisify } = await import('node:util');
    const { execFile } = await import('node:child_process');
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        new URL('./foundry-compatibility-trace.mjs', import.meta.url).pathname,
        '--web',
      ],
      { timeout: 55000 },
    );
    const { requests, webTools, forwarded } = JSON.parse(stdout);
    assert.equal(webTools, true);
    assert.equal(forwarded, requests.length);
    assert.ok(requests.some((r) => r.clientTools.includes('WebSearch')));
    assert.ok(!stdout.includes('/_t/'));
  },
);

test('a title, extra reviewer or an early main request cannot replace the follow-up', () => {
  for (const role of ['title', 'reviewer'])
    assert.throws(
      () => validateTrace([...recorded.slice(0, 2), { ...recorded[2], role }]),
      /follow-up/,
    );
  assert.throws(
    () => validateTrace([recorded[0], recorded[2], recorded[1]]),
    /follow-up/,
  );
  assert.throws(
    () => validateTrace([recorded[1], recorded[0], recorded[2]]),
    /reviewer/,
  );
});

test('only a complete successful main result closes the probe', async () => {
  const { hasMainResult } =
    await import('./foundry-compatibility-metadata.mjs');
  const frame = (result, status = 'success') =>
    '---NANOCLAW_OUTPUT_START---\n' +
    JSON.stringify({ status, result }) +
    '\n---NANOCLAW_OUTPUT_END---\n';
  const reviewer = frame('REVIEW_DONE');
  const main = frame('MAIN_DONE');
  assert.equal(hasMainResult(reviewer + frame('OK')), false);
  assert.equal(hasMainResult(reviewer + frame('MAIN_DONE', 'error')), false);
  assert.equal(hasMainResult(reviewer + main.slice(0, -5)), false);
  assert.equal(hasMainResult(reviewer + main), true);
});
