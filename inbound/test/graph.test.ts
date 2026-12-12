import Database from 'better-sqlite3';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeNet, contract, fixture } from './helpers.js';
import {
  GraphReader,
  graphSettings,
  notificationServer,
} from '../graph/reader.js';

// Synthetic Graph v1.0 examples. See docs/graph-intake.md for each payload's Microsoft source.
// https://learn.microsoft.com/en-us/graph/delta-query-messages
// https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0
const user = '722effaf-0433-4272-9ac4-d5ec11c3cd77';
const tenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const subscription = 'dfd11b2f-8222-4189-9545-4205c95d6235';
const id = 'AAMkAGUwNjQ4ZjIxLTQ3Y2Y8AAA=';
const start = contract.receivedAt;
const item = { id, receivedDateTime: start };
const folder = `https://graph.microsoft.com/v1.0/users/${user}/mailFolders('AQMkADNkNAAAgEMAAAA')/messages/delta`;
const next = folder + '?$skiptoken=sample-page';
const cursor = folder + '?$deltatoken=sample-state';
const secret = 'a'.repeat(64);
const env = {
  GRAPH_TENANT_ID: tenant,
  GRAPH_MAILBOX_ID: user,
  GRAPH_START_AT: start,
  GRAPH_MANAGED_IDENTITY: '1',
  CONTAINER_NETWORK: 'restricted',
  GRAPH_CLIENT_STATE: secret,
  GRAPH_NOTIFICATION_URL:
    'https://reader.example.org/graph-intake/notifications',
  GITHUB_REPO: 'example-org/program-repo',
  GITHUB_TOKEN: 'test-only',
  WEBHOOK_SECRET: 'test-webhook-secret',
  HOST_WEBHOOK_URL: 'https://bot.example.org/',
  INTAKE_GIT_AUTHOR_EMAIL: contract.gitAuthorEmail,
  GRAPH_STATE_DIR: '',
};
// https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks
// https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events
const notice = {
  subscriptionId: subscription,
  tenantId: tenant,
  clientState: secret,
  subscriptionExpirationDateTime: '2026-12-17T16:00:00.0000000Z',
};
const created = {
  ...notice,
  changeType: 'created',
  id: 'lsgTZMr9KwAAA',
  resource: `users/${user}@${tenant}/messages/${id}`,
  resourceData: {
    '@odata.type': '#Microsoft.Graph.Message',
    '@odata.id': `Users/${user}@${tenant}/Messages/${id}`,
    '@odata.etag': 'W/"CQAAABYAAADkrWGo7bouTKlsgTZMr9KwAAAUWRHf"',
    id,
  },
};
let reader: GraphReader;
let server: http.Server;
let net: FakeNet;
let mime: Uint8Array;
let pages: Response[];
let requests: {
  url: string;
  method: string;
  body: any;
  headers: http.IncomingHttpHeaders;
}[];
let now: number;
let origin: string;
let mimeStatus: number;
let mimeFails: Set<string>;
let mimeRetryAfter: string | undefined;
const open = (init = false) =>
  new GraphReader(graphSettings(env), {
    initialize: init,
    now: () => now,
    token: async () => 'fake-token',
    fetch: (url, options) =>
      url.startsWith('https://graph.microsoft.com/')
        ? fetch(
            origin + url.slice('https://graph.microsoft.com'.length),
            options,
          )
        : net.fetch(url, options),
  });
const page = (value: unknown[] = []) =>
  Response.json({ value, '@odata.deltaLink': cursor });
const messages = () =>
  requests.filter(
    (r) => r.url.includes('/messages/') && r.url.endsWith('/$value'),
  );
beforeEach(async () => {
  env.GRAPH_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-'));
  net = new FakeNet();
  now = Date.parse('2026-12-12T16:00:00Z');
  requests = [];
  pages = [];
  mimeStatus = 200;
  mimeFails = new Set();
  mimeRetryAfter = undefined;
  mime = fixture('plain-question.eml');
  let subscriptionBody: Record<string, unknown> = {};
  server = http
    .createServer(async (req, res) => {
      let raw = '';
      for await (const data of req) raw += data;
      const url = req.url!,
        method = req.method!,
        body = raw ? JSON.parse(raw) : null;
      requests.push({ url, method, body, headers: req.headers });
      // https://learn.microsoft.com/en-us/graph/api/subscription-post-subscriptions?view=graph-rest-1.0
      // https://learn.microsoft.com/en-us/graph/api/subscription-update?view=graph-rest-1.0
      if (url.startsWith('/v1.0/subscriptions')) {
        if (method === 'POST') subscriptionBody = body;
        res.writeHead(method === 'POST' ? 201 : 200, {
          'content-type': 'application/json',
        });
        res.end(
          JSON.stringify({
            '@odata.context':
              'https://graph.microsoft.com/v1.0/$metadata#subscriptions/$entity',
            ...subscriptionBody,
            ...body,
            id: subscription,
            clientState: null,
          }),
        );
        return;
      }
      if (url.endsWith('/$value')) {
        const failing = [...mimeFails].some((m) =>
          url.includes('/messages/' + encodeURIComponent(m) + '/'),
        );
        const status = failing ? 500 : mimeStatus;
        res.writeHead(status, {
          'Content-Type': 'text/plain',
          ...(mimeRetryAfter ? { 'Retry-After': mimeRetryAfter } : {}),
        });
        res.end(status === 200 ? mime : '');
        return;
      }
      const p = pages.shift() ?? page();
      res.writeHead(p.status, { 'content-type': 'application/json' });
      res.end(await p.text());
    })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  reader = open(true);
});
afterEach(() => {
  reader?.close();
  server.close();
  server.closeAllConnections();
  fs.rmSync(env.GRAPH_STATE_DIR, { recursive: true, force: true });
});

it.each(contract.cases)(
  'files %s as the intake author before the same host exchange',
  async (name) => {
    mime = fixture(name + '.eml');
    pages.push(page([item]));
    let committed = false;
    net.host = () => {
      committed = net.landed.length === 1;
      return Response.json({ ok: true });
    };
    await reader.tick();
    expect(committed).toBe(true);
    expect(net.landed[0].author.email).toBe(contract.gitAuthorEmail);
    const blobs = net
      .blobCalls()
      .map((c) => Buffer.from(c.body.content, 'base64'));
    expect(blobs).toEqual([
      Buffer.from(mime),
      Buffer.from(fixture(name + '.expected.md')),
    ]);
    const expected = JSON.parse(
      Buffer.from(fixture(name + '.expected.json')).toString(),
    );
    // Graph MIME has no independent SMTP envelope. Never manufacture that domain.
    expected.auth.envelope_from_domain = '';
    expect(net.hostCalls()[0].body).toEqual(expected);
    expect(messages()[0].url).toBe(
      `/v1.0/users/${user}/messages/${encodeURIComponent(id)}/$value`,
    );
    for (const req of requests) {
      expect(req.headers.authorization).toBe('Bearer fake-token');
      expect(req.headers.prefer).toContain('IdType="ImmutableId"');
    }
  },
);
it('ignores old mail, replays setup pages inclusively and deduplicates across notices, pages and restarts', async () => {
  pages.push(
    Response.json({
      value: [
        { id: 'old', receivedDateTime: '2026-11-19T14:59:59.999Z' },
        { id: 'gone', '@removed': { reason: 'deleted' } },
      ],
      '@odata.nextLink': next,
    }),
    page([item, item]),
  );
  await reader.tick();
  expect(
    requests.some(
      (r) => r.url === next.slice('https://graph.microsoft.com'.length),
    ),
  ).toBe(true);
  expect(reader.accept({ value: [created, created] })).toBe(true);
  reader.close();
  reader = open();
  pages.push(page([item]));
  await reader.tick();
  expect(requests.at(-1)?.url).toContain('$deltatoken=');
  expect(messages()).toHaveLength(1);
  expect(net.landed).toHaveLength(1);
  expect(net.hostCalls()).toHaveLength(1);
});
it('refetches a pending ID after a failed POST without storing mail or recommitting', async () => {
  pages.push(page([item]));
  net.host = () => new Response('', { status: 503 });
  await reader.tick();
  reader.close();
  for (const name of fs.readdirSync(env.GRAPH_STATE_DIR)) {
    const file = path.join(env.GRAPH_STATE_DIR, name);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    const text = fs.readFileSync(file, 'latin1');
    expect(text).not.toMatch(/capstone|praman|fake-token|test-webhook-secret/);
  }
  net.host = () => Response.json({ ok: true });
  now += 3600000;
  reader = open();
  await reader.tick();
  expect(messages()).toHaveLength(2);
  expect(net.landed).toHaveLength(1);
  expect(net.hostCalls()).toHaveLength(2);
});
it('requires explicit private initialization, pins mailbox and cutoff, rejects passwords and open identity networks', () => {
  expect(() => open(true)).toThrow();
  expect(() =>
    graphSettings({
      ...env,
      GRAPH_MANAGED_IDENTITY: '0',
      GRAPH_CLIENT_ID: user,
      GRAPH_CERTIFICATE_PATH: '/private/test.pem',
    }),
  ).not.toThrow();
  expect(() =>
    graphSettings({ ...env, GRAPH_START_AT: '2026-02-31T00:00:00Z' }),
  ).toThrow();
  expect(() =>
    graphSettings({ ...env, GRAPH_START_AT: 'yesterday' }),
  ).toThrow();
  expect(() => graphSettings({ ...env, GRAPH_CLIENT_SECRET: 'x' })).toThrow();
  expect(() => graphSettings({ ...env, CONTAINER_NETWORK: 'open' })).toThrow();
  expect(() =>
    graphSettings({ ...env, GRAPH_MANAGED_IDENTITY: '0' }),
  ).toThrow();
  reader.close();
  const original = { ...env };
  try {
    env.GRAPH_START_AT = '2020-01-01T00:00:00Z';
    expect(() => open()).toThrow();
    env.GRAPH_START_AT = start;
    env.GRAPH_MAILBOX_ID = tenant;
    expect(() => open()).toThrow();
    env.GRAPH_STATE_DIR = path.join(original.GRAPH_STATE_DIR, 'missing');
    expect(() => open()).toThrow();
  } finally {
    Object.assign(env, original);
  }
});
it('validates a challenge and checks every notice before waking the reader', async () => {
  await reader.tick();
  const wake = vi.fn();
  const listener = notificationServer(reader, wake).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const url =
      'http://127.0.0.1:' +
      (listener.address() as { port: number }).port +
      '/graph-intake/notifications';
    const post = (value: unknown[]) =>
      fetch(url, { method: 'POST', body: JSON.stringify({ value }) });
    const challenge = await fetch(url + '?validationToken=a%2Bb%20c', {
      method: 'POST',
    });
    expect(challenge.headers.get('content-type')).toContain('text/plain');
    expect(await challenge.text()).toBe('a+b c');
    for (const bad of [
      { clientState: 'wrong' },
      { tenantId: user },
      { subscriptionId: tenant },
    ]) {
      expect((await post([created, { ...created, ...bad }])).status).toBe(403);
    }
    expect(wake).not.toHaveBeenCalled();
    expect((await post([created])).status).toBe(202);
    expect(wake).toHaveBeenCalledOnce();
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
});
it('renews early, handles reauthorization, recovers missed changes and replaces removed subscriptions', async () => {
  await reader.tick();
  expect(requests[0].body).toMatchObject({
    resource: `/users/${user}/mailFolders('inbox')/messages`,
    notificationUrl: env.GRAPH_NOTIFICATION_URL,
    lifecycleNotificationUrl: env.GRAPH_NOTIFICATION_URL,
    changeType: 'created',
    clientState: secret,
  });
  expect(Date.parse(requests[0].body.expirationDateTime) - now).toBeLessThan(
    10080 * 60000,
  );
  now += 5.5 * 86400000;
  await reader.tick();
  expect(requests.at(-2)?.method).toBe('PATCH');
  for (const lifecycleEvent of [
    'reauthorizationRequired',
    'subscriptionRemoved',
    'missed',
  ]) {
    expect(reader.accept({ value: [{ ...notice, lifecycleEvent }] })).toBe(
      true,
    );
    if (lifecycleEvent === 'missed') pages.push(page([item]));
    await reader.tick();
    if (lifecycleEvent !== 'missed')
      expect(requests.at(-2)?.method).toBe(
        lifecycleEvent === 'subscriptionRemoved' ? 'POST' : 'PATCH',
      );
  }
  expect(net.landed).toHaveLength(1);
});
it('refuses foreign pagination and malformed receipt times without advancing', async () => {
  pages.push(
    Response.json({
      value: [],
      '@odata.nextLink': 'https://example.org/v1.0/messages/delta',
    }),
    page([{ id, receivedDateTime: 'bad' }]),
    page([item]),
  );
  await reader.tick();
  await reader.tick();
  await reader.tick();
  expect(requests.filter((r) => r.url.includes('$select'))).toHaveLength(3);
  expect(net.landed).toHaveLength(1);
});
// https://learn.microsoft.com/en-us/troubleshoot/exchange/email-delivery/ndr/non-delivery-reports-in-exchange-online
it('removes delivery failures from agent intake and sends only the returned Message-ID for host correlation', async () => {
  const messageId = '<outreach-' + 'a'.repeat(32) + '@example.org>';
  mime = Buffer.from(
    [
      'From: postmaster@example.org',
      'MIME-Version: 1.0',
      'Content-Type: multipart/report; report-type=delivery-status; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'failed',
      '--b',
      'Content-Type: message/delivery-status',
      '',
      'Reporting-MTA: dns; mx.example.org',
      '',
      'Final-Recipient: rfc822; person@example.edu',
      'Action: failed',
      'Status: 5.1.1',
      '',
      '--b',
      'Content-Type: message/rfc822',
      '',
      'Message-ID: ' + messageId,
      'Subject: test',
      '',
      'original',
      '--b--',
      '',
    ].join('\r\n'),
  );
  pages.push(page([item]));
  await reader.tick();
  expect(net.landed).toHaveLength(0);
  expect(net.hostCalls().map((c) => [c.url, c.body])).toEqual([
    ['https://bot.example.org/graph-intake/ndr', { messageId }],
  ]);
});

// https://learn.microsoft.com/en-us/graph/delta-query-overview#token-duration
it('restarts an expired cursor from the original cutoff without replaying processed IDs', async () => {
  pages.push(
    page([item]),
    Response.json(
      { error: { code: 'syncStateNotFound', message: 'expired' } },
      { status: 400 },
    ),
    page([
      item,
      { id: 'old', receivedDateTime: '2026-11-19T14:59:00Z' },
      { ...item, id: 'new' },
    ]),
  );
  await reader.tick();
  await reader.tick();
  expect(messages()).toHaveLength(2);
  expect(messages().at(-1)?.url).toContain('/messages/new/');
  expect(requests.filter((r) => r.url.includes('$select'))).toHaveLength(2);
});
it('does not post when filing fails, and refuses changed retry bytes', async () => {
  pages.push(page([item]));
  net.githubDown = true;
  await reader.tick();
  expect(net.hostCalls()).toHaveLength(0);
  net.githubDown = false;
  now += 120000;
  mime = fixture('routed-approval.eml');
  await reader.tick();
  expect(net.landed).toHaveLength(0);
  now += 120000;
  mime = fixture('plain-question.eml');
  await reader.tick();
  expect(net.landed).toHaveLength(1);
  expect(net.hostCalls()).toHaveLength(1);
});

it('refuses old subscriptions after a secret change and after expiry', async () => {
  await reader.tick();
  reader.close();
  const previous = env.GRAPH_CLIENT_STATE;
  try {
    env.GRAPH_CLIENT_STATE = 'b'.repeat(64);
    reader = open();
    expect(reader.accept({ value: [created] })).toBe(false);
    await reader.tick();
    const current = { ...created, clientState: env.GRAPH_CLIENT_STATE };
    expect(reader.accept({ value: [current] })).toBe(true);
    now += 7 * 86400000;
    expect(reader.accept({ value: [current] })).toBe(false);
    await reader.tick();
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(3);
  } finally {
    env.GRAPH_CLIENT_STATE = previous;
  }
});
it('resumes the last saved page across a restart while a subscription is active', async () => {
  pages.push(
    Response.json({ value: [], '@odata.nextLink': next }),
    new Response(null, { status: 503 }),
  );
  await reader.tick();
  reader.close();
  reader = open();
  pages.push(page([item]));
  await reader.tick();
  expect(requests.filter((r) => r.url.includes('$skiptoken'))).toHaveLength(2);
  expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  expect(net.hostCalls()).toHaveLength(1);
});

// Issue 110: a message that cannot be processed must end, once, with an
// operator alert that holds only its Graph ID and a reason class.
const hour = 3600000;
const alerts = () =>
  net.hostCalls().filter((c) => c.url.endsWith('/graph-intake/failed'));
const received = new Date(Date.parse(start)).toISOString();
const fetchesOf = (m: string) =>
  messages().filter((r) =>
    r.url.includes('/messages/' + encodeURIComponent(m) + '/'),
  );
const alertOk = (other: () => Response) => (c: { url: string }) =>
  c.url.endsWith('/graph-intake/failed')
    ? new Response(null, { status: 204 })
    : other();
async function ticks(n: number, step = 2 * hour) {
  for (let i = 0; i < n; i++) {
    await reader.tick();
    now += step;
  }
}

it.each([
  [
    'too-large',
    () => {
      mime = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
    },
  ],
  [
    'empty',
    () => {
      mime = Buffer.alloc(0);
    },
  ],
  [
    'missing',
    () => {
      mimeStatus = 404;
    },
  ],
  [
    'refused',
    () => {
      net.host = alertOk(() => new Response('', { status: 422 }));
    },
  ],
])(
  'stops after three attempts on a %s message and sends one alert without mail content',
  async (reason, setup) => {
    setup();
    pages.push(page([item]));
    await ticks(6);
    expect(fetchesOf(id)).toHaveLength(3);
    expect(alerts().map((c) => c.body)).toEqual([{ id, reason, received }]);
    expect(alerts()[0].headers.Authorization).toBe(
      'Bearer test-webhook-secret',
    );
    await ticks(3);
    expect(fetchesOf(id)).toHaveLength(3);
    expect(alerts()).toHaveLength(1);
  },
);

it('stops on bytes that keep changing after the first fetch', async () => {
  pages.push(page([item]));
  net.githubDown = true;
  await ticks(1);
  net.githubDown = false;
  mime = fixture('routed-approval.eml');
  await ticks(6);
  expect(fetchesOf(id)).toHaveLength(4);
  expect(alerts().map((c) => c.body)).toEqual([
    { id, reason: 'changed', received },
  ]);
  expect(net.landed).toHaveLength(0);
});

it.each([
  [
    'Graph',
    () => {
      mimeStatus = 503;
    },
    () => {
      mimeStatus = 200;
    },
  ],
  [
    'the private Git host',
    () => {
      net.githubDown = true;
    },
    () => {
      net.githubDown = false;
    },
  ],
  [
    'the host webhook',
    () => {
      net.host = alertOk(() => new Response('', { status: 503 }));
    },
    () => {
      net.host = () => Response.json({ ok: true });
    },
  ],
])(
  'a two-day outage of %s spends no attempts and tries one message per pass',
  async (_service, down, up) => {
    pages.push(
      page(['m1', 'm2', 'm3'].map((m) => ({ id: m, receivedDateTime: start }))),
    );
    down();
    for (let i = 0; i < 24; i++) {
      const before = messages().length;
      await reader.tick();
      expect(messages().length - before).toBeLessThanOrEqual(1);
      now += 2 * hour;
    }
    up();
    await ticks(4);
    expect(alerts()).toHaveLength(0);
    for (const m of ['m1', 'm2', 'm3'])
      expect(fetchesOf(m).length).toBeGreaterThan(1);
    expect(
      net.hostCalls().filter((c) => !c.url.includes('/graph-intake/')),
    ).not.toHaveLength(0);
  },
);

it('ends retries for one message that keeps failing while other mail is delivered', async () => {
  mimeFails.add('stuck');
  pages.push(page([{ id: 'stuck', receivedDateTime: start }]));
  for (let i = 1; i <= 12; i++) {
    await reader.tick();
    now += 2 * hour;
    pages.push(page([{ id: 'next' + i, receivedDateTime: start }]));
  }
  expect(fetchesOf('stuck')).toHaveLength(9);
  expect(alerts().map((c) => c.body)).toEqual([
    { id: 'stuck', reason: 'unavailable', received },
  ]);
});

it('ends retries for a message that fails for seven days with no other delivery', async () => {
  pages.push(page([item]));
  net.host = alertOk(() => new Response('', { status: 503 }));
  await ticks(8 * 12);
  expect(alerts().map((c) => c.body)).toEqual([
    { id, reason: 'not-acknowledged', received },
  ]);
  const seen = fetchesOf(id).length;
  await ticks(3);
  expect(fetchesOf(id)).toHaveLength(seen);
});

it('repeats an undelivered alert until the host takes it, then stays quiet', async () => {
  mimeStatus = 404;
  let alertUp = false;
  net.host = (c) =>
    c.url.endsWith('/graph-intake/failed')
      ? new Response(null, { status: alertUp ? 204 : 503 })
      : Response.json({ ok: true });
  pages.push(page([item]));
  await ticks(5);
  expect(alerts().length).toBeGreaterThan(1);
  alertUp = true;
  await ticks(1);
  const sent = alerts().length;
  await ticks(3);
  expect(alerts()).toHaveLength(sent);
  expect(fetchesOf(id)).toHaveLength(3);
});

it('forgets processed IDs after 90 days and never accepts them again from a full rescan', async () => {
  pages.push(page([item]));
  await reader.tick();
  expect(net.landed).toHaveLength(1);
  now += 91 * 86400000;
  await reader.tick();
  reader.close();
  const file = path.join(env.GRAPH_STATE_DIR, 'reader.db');
  const db = new Database(file);
  expect(db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({
    n: 0,
  });
  db.close();
  reader = open();
  const fresh = new Date(now - 86400000).toISOString();
  pages.push(
    Response.json(
      { error: { code: 'syncStateNotFound', message: 'expired' } },
      { status: 400 },
    ),
    page([
      item,
      { id: 'old', receivedDateTime: '2026-11-19T14:59:59.999Z' },
      { id: 'fresh', receivedDateTime: fresh },
    ]),
  );
  await reader.tick();
  expect(fetchesOf(id)).toHaveLength(1);
  expect(fetchesOf('old')).toHaveLength(0);
  expect(fetchesOf('fresh')).toHaveLength(1);
});

it('upgrades state that was initialized before retry limits', async () => {
  reader.close();
  const file = path.join(env.GRAPH_STATE_DIR, 'reader.db');
  const db = new Database(file);
  const { identity, binding } = db
    .prepare('SELECT identity, binding FROM sync')
    .get() as { identity: string; binding: string };
  // The schema that pull request 108 created.
  db.exec(`DROP TABLE sync; DROP TABLE messages;
    CREATE TABLE sync (singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    identity TEXT NOT NULL, cursor TEXT, subscription TEXT, expiry INTEGER, renew INTEGER DEFAULT 0, binding TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY, received INTEGER NOT NULL, retry INTEGER DEFAULT 0, digest TEXT);
    CREATE INDEX due ON messages(retry);`);
  db.prepare('INSERT INTO sync(singleton,identity,binding) VALUES(1,?,?)').run(
    identity,
    binding,
  );
  db.prepare('INSERT INTO messages(id,received) VALUES(?,?)').run(
    'queued',
    Date.parse(start),
  );
  db.close();
  reader = open();
  mimeStatus = 404;
  await ticks(4);
  expect(fetchesOf('queued')).toHaveLength(3);
  expect(alerts().map((c) => c.body)).toEqual([
    { id: 'queued', reason: 'missing', received },
  ]);
});

// https://learn.microsoft.com/en-us/graph/throttling-limits (Outlook: per app
// and mailbox; honor Retry-After when Graph sends it).
it('waits as long as Graph asks after a throttled fetch, without spending an attempt', async () => {
  pages.push(page([item]));
  mimeStatus = 429;
  mimeRetryAfter = '600';
  await reader.tick();
  mimeStatus = 200;
  now += 5 * 60000;
  await reader.tick();
  expect(fetchesOf(id)).toHaveLength(1);
  now += 6 * 60000;
  await reader.tick();
  expect(fetchesOf(id)).toHaveLength(2);
  expect(net.landed).toHaveLength(1);
  expect(alerts()).toHaveLength(0);
});

it('raises the 90-day line only after a scan that spans passes has finished', async () => {
  now += 100 * 86400000;
  for (let i = 0; i < 20; i++)
    pages.push(Response.json({ value: [], '@odata.nextLink': next }));
  pages.push(page([item]));
  await reader.tick();
  expect(fetchesOf(id)).toHaveLength(0);
  await reader.tick();
  expect(fetchesOf(id)).toHaveLength(1);
  expect(net.landed).toHaveLength(1);
});
