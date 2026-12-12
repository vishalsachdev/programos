import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// The host's half of the contract with the intake worker in `inbound/`.
//
// `inbound/fixtures/` holds, for each synthetic message, the original
// (`*.eml`) and what the worker builds from it: the Markdown copy
// (`*.expected.md`) and the webhook payload (`*.expected.json`). The worker's
// own tests prove it builds exactly those files. Here the same files go
// through the real webhook handler and a real RepoReader over a git mirror,
// committed the way the worker commits them: both files in one commit, by
// the author in `contract.json`.

// The system assigns a free port at connect(); see connectOnFreePort.
let TEST_PORT = 0;

const hoisted = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR || '/tmp'}/programos-inbound-intake-${process.pid}`;
  process.env.WEBHOOK_PORT = '0';
  process.env.WEBHOOK_HOST = '127.0.0.1';
  // The real reader is used, pointed at a mirror this test creates.
  process.env.PROGRAM_READ_MIRROR = `${dir}/mirror.git`;
  return { dir };
});

const mocks = vi.hoisted(() => ({
  telegramFetch: vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response('{}', { status: 200 }),
  ),
  sendOutboundEmailResult: vi.fn(
    async (..._args: unknown[]) =>
      ({ status: 'sent', resendId: 're_relay' }) as const,
  ),
}));

vi.mock('../env.js', () => ({
  readEnvFile: () => ({
    WEBHOOK_SECRET: 'test-secret',
    RESEND_API_KEY: 're_test',
    TELEGRAM_BOT_TOKEN: 'telegram-test-token',
    TELEGRAM_ADMIN_CHAT_ID: 'telegram-admin',
    GITHUB_PUSH_WEBHOOK_SECRET: 'push-secret',
  }),
}));

vi.mock('../program-repo.js', () => ({
  CHECKOUT_OWNER: { uid: 1000, gid: 1000 },
  checkoutGitOptions: () => ({
    cwd: process.env.PROGRAM_REPO,
    env: process.env,
    timeout: 30_000,
  }),
  getProgramRepoPath: () => process.env.PROGRAM_REPO || '/tmp/missing',
}));

vi.mock('../outbound-email.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../outbound-email.js')>();
  return {
    ...actual,
    sendOutboundEmailResult: mocks.sendOutboundEmailResult,
    peekOutboundEmailResult: () => ({ state: 'none' as const }),
  };
});

import './webhook.js';
import * as readers from '../repo-reader.js';
import { connectOnFreePort } from '../test-support/webhook-test-port.js';
import { flushAuditLog } from '../audit-log.js';
import {
  getDatabase,
  _closeDatabase,
  _initTestDatabase,
  getRoutedApprovalEvidence,
} from '../db.js';
import { isAutoReplyEml } from '../email-loop-detection.js';
import { getChannelFactory } from './registry.js';

const FIXTURES = path.join(process.cwd(), 'inbound', 'fixtures');

interface Contract {
  gitAuthorName: string;
  gitAuthorEmail: string;
  cases: string[];
}

interface WorkerPayload {
  auth: { envelope_from_domain: string };
  filename: string;
  subject: string;
  from: string;
  message_id: string;
  raw_file_path: string;
  eml_file_path: string;
}

const contract: Contract = JSON.parse(
  fs.readFileSync(path.join(FIXTURES, 'contract.json'), 'utf-8'),
);

function payloadOf(name: string): WorkerPayload {
  return JSON.parse(
    fs.readFileSync(path.join(FIXTURES, `${name}.expected.json`), 'utf-8'),
  );
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf-8' },
  );
}

const upstream = path.join(hoisted.dir, 'upstream');

/** Both files in one commit by the intake author: what the worker does. */
function commitFixture(
  name: string,
  authorEmail = contract.gitAuthorEmail,
): WorkerPayload {
  const payload = payloadOf(name);
  for (const [rel, source] of [
    [payload.eml_file_path, `${name}.eml`],
    [payload.raw_file_path, `${name}.expected.md`],
  ]) {
    fs.mkdirSync(path.dirname(path.join(upstream, rel)), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, source), path.join(upstream, rel));
  }
  git(upstream, 'add', '-A');
  git(
    upstream,
    '-c',
    `user.name=${contract.gitAuthorName}`,
    '-c',
    `user.email=${authorEmail}`,
    'commit',
    '-m',
    `Inbound email: ${payload.filename}`,
  );
  return payload;
}

function post(
  urlPath: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: urlPath,
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const deliver = (payload: WorkerPayload) =>
  post('/', JSON.stringify(payload), { authorization: 'Bearer test-secret' });

function pushEvent(): Promise<{ status: number; body: string }> {
  const body = JSON.stringify({ ref: 'refs/heads/main', commits: [] });
  const sig = `sha256=${crypto.createHmac('sha256', 'push-secret').update(body).digest('hex')}`;
  return post('/api/github-push', body, { 'x-hub-signature-256': sig });
}

describe.each(['Cloudflare', 'Graph'])('%s intake', (source) => {
  function commitAsWorker(name: string) {
    const payload = commitFixture(name);
    // inbound/test/graph.test.ts checks the exact same bytes and payload,
    // except Graph has no independent SMTP envelope domain to report.
    if (source === 'Graph') payload.auth.envelope_from_domain = '';
    return payload;
  }
  const onMessage = vi.fn();
  let checkout: string;
  let disconnect: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fs.rmSync(hoisted.dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(upstream, 'program'), { recursive: true });
    fs.mkdirSync(path.join(upstream, 'discussions'), { recursive: true });
    git(upstream, 'init', '-b', 'main');
    // The allowlist is a protected file: its commit needs an admin author.
    git(upstream, 'config', 'user.email', 'avery.personal@gmail.com');
    git(upstream, 'config', 'user.name', 'Avery Morgan');
    fs.writeFileSync(
      path.join(upstream, 'program', 'EMAIL_ALLOWLIST.md'),
      [
        '| Name | Email | Role | Access | Notes |',
        '|---|---|---|---|---|',
        '| Avery Morgan | avery@example.edu | Director | read-write | Program Director · **coordinator-cohort: founding** |',
        '| Omar Haddad | ohaddad@example.edu | Staff | read-write | Oversight · **coordinator-cohort: founding** |',
        '| Priya Raman | praman@example.edu | Faculty | read-write | Teaching · **coordinator-cohort: founding** |',
        '| Zoë Müller | zmuller@example.edu | Faculty | read-write | Teaching · **coordinator-cohort: founding** |',
        '| June Hale | jhl@example.edu | Admissions | read-only | Admissions. Any updates she sends route to **Omar Haddad (ohaddad)** for approval · **coordinator-cohort: team-expansion** |',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(upstream, 'discussions', 'OPEN_QUESTIONS.md'),
      '# Open questions\n\n## Routed Approvals\n',
    );
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-m', 'init');
    execFileSync('git', [
      'clone',
      '--mirror',
      upstream,
      process.env.PROGRAM_READ_MIRROR!,
    ]);

    // The second transport starts with a fresh mirror at the same path.
    _initTestDatabase();
    const reader = new readers.RepoReader(process.env.PROGRAM_READ_MIRROR!);
    expect(reader.init()).toBe(true);
    vi.spyOn(readers, 'getRepoReader').mockReturnValue(reader);
    vi.stubGlobal('fetch', mocks.telegramFetch);
    const channel = getChannelFactory('webhook')?.({
      onMessage,
      onChatMetadata: vi.fn(),
      registeredGroups: () => ({}),
    });
    if (!channel) throw new Error('webhook channel not registered');
    disconnect = () => channel.disconnect();
    TEST_PORT = await connectOnFreePort(channel);
  });

  beforeEach(() => {
    _initTestDatabase();
    checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-intake-'));
    fs.mkdirSync(path.join(checkout, '.git'));
    vi.stubEnv('PROGRAM_REPO', checkout);
    onMessage.mockClear();
    mocks.telegramFetch.mockClear();
    mocks.sendOutboundEmailResult.mockClear();
  });

  afterEach(() => {
    flushAuditLog();
    _closeDatabase();
    vi.unstubAllEnvs();
    fs.rmSync(checkout, { recursive: true, force: true });
  });

  afterAll(async () => {
    await disconnect?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(hoisted.dir, { recursive: true, force: true });
  });

  if (source === 'Graph')
    it('records only reports tied to an actual send, behind the existing secret, without agent dispatch', async () => {
      const id =
        '<outreach-' +
        crypto
          .createHash('sha256')
          .update('example-send')
          .digest('hex')
          .slice(0, 32) +
        '@example.org>';
      const report = (messageId: string, secret = 'test-secret') =>
        post('/graph-intake/ndr', JSON.stringify({ messageId }), {
          authorization: 'Bearer ' + secret,
        });
      expect((await report(id, 'wrong')).status).toBe(401);
      expect((await report(id)).status).toBe(204);
      getDatabase()
        .prepare(
          `INSERT INTO outbound_email_outbox
      (delivery_id,lane,status,email_json,send_options_json,result_json,intended_json,created_at,updated_at)
      VALUES ('example-send','transactional','sent','{}','{}',?,'[]','now','now')`,
        )
        .run(JSON.stringify({ status: 'sent', resendId: 'provider-57' }));
      expect((await report(id)).status).toBe(200);
      expect((await report(id)).status).toBe(200);
      const dir = path.join(
        process.env.PROGRAM_HOST_REPO!,
        'discussions',
        'audit-log',
      );
      const text = fs
        .readdirSync(dir)
        .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
        .join('');
      expect(
        text.match(/Delivery-Problem-ID:\*\* graph-ndr:provider-57/g),
      ).toHaveLength(1);
      expect(onMessage).not.toHaveBeenCalled();
      expect(mocks.sendOutboundEmailResult).not.toHaveBeenCalled();
    });

  if (source === 'Graph')
    it('alerts the operator once per message the reader gave up on, naming only its ID and reason', async () => {
      const graphId = 'AAMkAGUwNjQ4ZjIxLTQ3Y2Y8AAA=';
      const received = '2026-12-12T16:00:00.000Z';
      const fail = (body: unknown, secret = 'test-secret') =>
        post('/graph-intake/failed', JSON.stringify(body), {
          authorization: 'Bearer ' + secret,
        });
      expect(
        (await fail({ id: graphId, reason: 'too-large', received }, 'wrong'))
          .status,
      ).toBe(401);
      for (const bad of [
        { id: graphId, reason: 'something-else', received },
        { id: 'a\nb', reason: 'missing', received },
        { id: '', reason: 'missing', received },
        { id: 'a'.repeat(1025), reason: 'missing', received },
        { id: graphId, reason: 'missing', received, subject: 'mail text' },
        { id: graphId, reason: 'missing', received: 'yesterday' },
        { id: graphId, reason: 'missing' },
        [graphId, 'missing', received],
      ])
        expect((await fail(bad)).status).toBe(400);
      expect(mocks.telegramFetch).not.toHaveBeenCalled();

      expect(
        (await fail({ id: graphId, reason: 'too-large', received })).status,
      ).toBe(204);
      expect(mocks.telegramFetch).toHaveBeenCalledOnce();
      const text = JSON.parse(
        String(mocks.telegramFetch.mock.calls[0][1]?.body),
      ).text as string;
      expect(text).toContain(graphId);
      expect(text).toContain('too-large');
      expect(text).toContain(received);

      // The reader repeats an alert whose answer it lost or gave up on
      // (30 seconds). The repeat is acknowledged and not sent again.
      expect(
        (await fail({ id: graphId, reason: 'too-large', received })).status,
      ).toBe(204);
      expect(mocks.telegramFetch).toHaveBeenCalledOnce();

      // A transient alert failure asks the reader to send it again, and the
      // next try does send.
      const other = 'AAMkAGUwNjQ4ZjIxLTQ3Y2Y9BBB=';
      mocks.telegramFetch.mockResolvedValueOnce(
        new Response('', { status: 502 }),
      );
      expect(
        (await fail({ id: other, reason: 'missing', received })).status,
      ).toBe(503);
      expect(
        (await fail({ id: other, reason: 'missing', received })).status,
      ).toBe(204);
      expect(mocks.telegramFetch).toHaveBeenCalledTimes(3);

      // A repeat that arrives while the first send is still running waits
      // for it and sends nothing.
      const slow = 'AAMkAGUwNjQ4ZjIxLTQ3Y2Y9CCC=';
      let finish = () => {};
      mocks.telegramFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve(new Response('{}', { status: 200 }));
          }),
      );
      const first = fail({ id: slow, reason: 'changed', received });
      await vi.waitFor(() =>
        expect(mocks.telegramFetch).toHaveBeenCalledTimes(4),
      );
      const second = fail({ id: slow, reason: 'changed', received });
      await new Promise((resolve) => setTimeout(resolve, 50));
      finish();
      expect((await first).status).toBe(204);
      expect((await second).status).toBe(204);
      expect(mocks.telegramFetch).toHaveBeenCalledTimes(4);

      expect(onMessage).not.toHaveBeenCalled();
      expect(mocks.sendOutboundEmailResult).not.toHaveBeenCalled();
    });

  it('accepts the payload for a plain question, points the agent at the Markdown copy, and skips a repeat', async () => {
    const payload = commitAsWorker('plain-question');
    const res = await deliver(payload);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true });
    expect(JSON.parse(res.body)).not.toHaveProperty('skipped');

    expect(onMessage).toHaveBeenCalledOnce();
    const content: string = onMessage.mock.calls[0][1].content;
    expect(content).toContain(`**File:** ${payload.raw_file_path}`);
    expect(payload.raw_file_path).toMatch(/^discussions\/raw\/.+\.md$/);
    expect(content).toContain(
      '**Subject:** When is the capstone proposal due?',
    );
    expect(content).toContain('**From:** praman@example.edu');
    expect(content).toContain('**Message-ID:** plain-1119@example.edu');
    expect(onMessage.mock.calls[0][1].sender).toBe('praman@example.edu');

    // A repeated POST of the same payload (the worker retries when it did
    // not see an answer) is recognised by its Message-ID and not processed
    // again. The host keeps this memory in the process only.
    const again = await deliver(payload);
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body)).toMatchObject({
      ok: true,
      skipped: true,
      reason: 'duplicate',
    });
    expect(onMessage).toHaveBeenCalledOnce();
  });

  it('accepts a multipart message with an attachment and a non-ASCII subject', async () => {
    const payload = commitAsWorker('multipart-attachment');
    const res = await deliver(payload);
    expect(res.status).toBe(200);
    expect(onMessage).toHaveBeenCalledOnce();
    const content: string = onMessage.mock.calls[0][1].content;
    // The host takes the subject from the committed original; it agrees
    // with the one the worker decoded.
    expect(payload.subject).toBe('Réunion du comité — budget 2027');
    expect(content).toContain(`**Subject:** ${payload.subject}`);
    // To and Cc come from the headers of the committed original.
    expect(content).toContain('**To:** Program Inbox <program@example.org>');
    expect(content).toContain(
      '**CC:** "Raman, Priya" <praman@example.edu>, dean-office@example.edu',
    );
    // One attachment is under the high-attachment threshold: no receipt
    // step, no "manifest not terminal" retry.
    expect(content).not.toContain('High-attachment handling');
  });

  it('stops an auto-reply: the loop guard reads the headers in the Markdown copy', async () => {
    expect(
      await isAutoReplyEml(path.join(FIXTURES, 'auto-reply.expected.md')),
    ).toMatchObject({ isAutoReply: true });
    expect(
      await isAutoReplyEml(path.join(FIXTURES, 'plain-question.expected.md')),
    ).toEqual({ isAutoReply: false });

    const res = await deliver(commitAsWorker('auto-reply'));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, skipped: true });
    expect(JSON.parse(res.body).reason).toMatch(/^auto-reply: /);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('passes a routed-approval exchange using the original the worker committed', async () => {
    const payload = commitAsWorker('routed-approval');
    // The payload carries no body. The quoted sentence below is split by a
    // quoted-printable soft line break in the committed .eml, so the host
    // can only have it by reading and decoding that file.
    expect(payload).not.toHaveProperty('inbound_text');
    expect(payload).not.toHaveProperty('raw_email');
    const words = 'The webinar series moves to Thursdays starting in November.';
    expect(
      fs.readFileSync(path.join(FIXTURES, 'routed-approval.eml'), 'utf-8'),
    ).not.toContain(words);

    const intake = await deliver(payload);
    expect(intake.status).toBe(200);
    const evidence = getRoutedApprovalEvidence(payload.raw_file_path);
    expect(evidence).toMatchObject({
      sender: 'jhl@example.edu',
      subject: 'Re: Admissions updates',
      messageId: 'june-1024@example.edu',
    });
    expect(evidence?.texts.join('\n')).toContain(words);

    // The agent's turn: it files the entry, citing the **File:** path.
    fs.writeFileSync(
      path.join(upstream, 'discussions', 'OPEN_QUESTIONS.md'),
      [
        '# Open questions',
        '',
        '## Routed Approvals',
        '',
        `- [ ] **Routed to Omar Haddad (ohaddad): admissions updates** (Sender: jhl@example.edu; Approver: ohaddad@example.edu; Raw: ${payload.raw_file_path}) (Added: 2026-10-24)`,
        `  - Sender's words: "${words}"`,
        '',
      ].join('\n'),
    );
    git(upstream, 'add', '-A');
    git(
      upstream,
      '-c',
      'user.email=program-bot@example.org',
      'commit',
      '-m',
      'Route admissions update for approval',
    );
    expect((await pushEvent()).status).toBe(200);

    await vi.waitFor(() =>
      expect(mocks.sendOutboundEmailResult).toHaveBeenCalledOnce(),
    );
    const [email, opts] = mocks.sendOutboundEmailResult.mock.calls[0] as [
      { to: string; cc?: string; subject: string; body: string },
      { sourceGroup: string },
    ];
    expect(email).toMatchObject({
      to: 'ohaddad@example.edu',
      cc: 'jhl@example.edu',
      subject: 'For your approval: Admissions updates',
    });
    expect(email.body).toContain(`"${words}"`);
    expect(opts.sourceGroup).toBe('routed-approval');
    // The operator notice is the last step of the relay.
    await vi.waitFor(() => expect(mocks.telegramFetch).toHaveBeenCalled());
    const notice = JSON.parse(
      (mocks.telegramFetch.mock.calls[0][1] as RequestInit).body as string,
    ).text;
    expect(notice).toContain('Coordinator routed approval (G42)');
  });

  it('does not use an original committed by another author as evidence', async () => {
    // Why the worker's GIT_AUTHOR_EMAIL must equal the author the host
    // accepts: with any other author the host has no copy of the words.
    const name = 'routed-approval';
    const original = fs.readFileSync(path.join(FIXTURES, `${name}.eml`));
    const payload = {
      ...payloadOf(name),
      filename: 'other-author.md',
      message_id: '<other-author@example.edu>',
      raw_file_path: 'discussions/raw/other-author.md',
      eml_file_path: 'discussions/raw/other-author.eml',
    };
    fs.writeFileSync(
      path.join(upstream, payload.eml_file_path),
      original
        .toString('utf-8')
        .replace('<june-1024@example.edu>', payload.message_id),
    );
    fs.writeFileSync(path.join(upstream, payload.raw_file_path), '# copy\n');
    git(upstream, 'add', '-A');
    git(
      upstream,
      '-c',
      'user.email=someone-else@example.org',
      'commit',
      '-m',
      'Inbound email: other-author.md',
    );
    expect((await deliver(payload)).status).toBe(200);
    expect(
      getRoutedApprovalEvidence(payload.raw_file_path)?.texts ?? [],
    ).toEqual([]);
  });
});
