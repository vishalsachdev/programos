import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { FetchLike } from '../src/github.js';
import { openState, route, timestamp, guid, type Config } from './state.js';
import { deliver, readMime } from './delivery.js';
export { graphSettings } from './state.js';

const graph = 'https://graph.microsoft.com/v1.0';
const day = 86400000;
type Sync = {
  cursor: string | null;
  subscription: string | null;
  expiry: number | null;
  renew: number;
};
type Pending = { id: string; received: number; digest: string | null };
interface Dependencies {
  initialize?: boolean;
  now: () => number;
  token: () => Promise<string>;
  fetch: FetchLike;
}

export class GraphReader {
  private readonly db;
  private readonly user;
  private readonly fetch: FetchLike;
  constructor(
    private readonly config: Config,
    private readonly deps: Dependencies,
  ) {
    this.db = openState(config, !!deps.initialize);
    this.user = '/users/' + config.mailbox;
    this.fetch = (url, init) =>
      deps.fetch(url, {
        ...init,
        redirect: 'error',
        signal: init?.signal ?? AbortSignal.timeout(30000),
      });
  }
  close() {
    if (this.db.open) this.db.close();
  }
  private sync() {
    return this.db.prepare('SELECT * FROM sync').get() as Sync;
  }

  // A notice only wakes delta. Neither resource nor resourceData can select
  // a mailbox or cause a message fetch. Validate the whole batch first.
  accept(body: unknown): boolean {
    const values = (body as { value?: unknown })?.value;
    const { subscription, expiry } = this.sync();
    if (
      !subscription ||
      !expiry ||
      expiry <= this.deps.now() ||
      !Array.isArray(values) ||
      !values.length
    )
      return false;
    const wanted = Buffer.from(this.config.clientState);
    let removed = false,
      renew = false;
    for (const n of values) {
      if (
        n?.subscriptionId !== subscription ||
        n.tenantId !== this.config.tenantId ||
        typeof n.clientState !== 'string'
      )
        return false;
      const token = Buffer.from(n.clientState);
      if (token.length !== wanted.length || !timingSafeEqual(token, wanted))
        return false;
      switch (n.lifecycleEvent) {
        case 'subscriptionRemoved':
          removed = true;
          break;
        case 'reauthorizationRequired':
          renew = true;
          break;
        case 'missed':
          break;
        case undefined:
          if (n.changeType !== 'created') return false;
          break;
        default:
          return false;
      }
    }
    if (removed) this.forget();
    else if (renew) this.db.prepare('UPDATE sync SET renew=renew+1').run();
    return true;
  }

  private forget() {
    this.db
      .prepare('UPDATE sync SET subscription=NULL,expiry=NULL,renew=0')
      .run();
  }
  private async request(url: string, method = 'GET', body?: unknown) {
    if (!url.startsWith(graph + '/'))
      throw new Error('Unexpected Graph origin');
    return this.fetch(url, {
      method,
      headers: {
        Authorization: 'Bearer ' + (await this.deps.token()),
        Prefer: 'IdType="ImmutableId"',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  private async subscribe(): Promise<void> {
    const now = this.deps.now();
    const { subscription, expiry, renew } = this.sync();
    if (subscription && expiry && expiry > now + day && !renew) return;
    const patch = subscription && expiry && expiry > now;
    const expirationDateTime = new Date(now + 6 * day).toISOString();
    const { notificationUrl, clientState } = this.config;
    const endpoint = graph + '/subscriptions';
    const res = patch
      ? await this.request(endpoint + '/' + subscription, 'PATCH', {
          expirationDateTime,
        })
      : await this.request(endpoint, 'POST', {
          changeType: 'created',
          resource: this.user + "/mailFolders('inbox')/messages",
          notificationUrl,
          lifecycleNotificationUrl: notificationUrl,
          clientState,
          expirationDateTime,
        });
    if (patch && (res.status === 404 || res.status === 410)) {
      this.forget();
      return this.subscribe();
    }
    if (!res.ok) throw new Error('Subscription failed');
    const result = (await res.json()) as {
      id: string;
      expirationDateTime: string;
    };
    const until = timestamp(result.expirationDateTime);
    if (
      !guid.test(result.id) ||
      until <= now ||
      (patch && result.id !== subscription)
    )
      throw new Error('Bad subscription');
    // A removal or challenge can arrive while PATCH is in flight.
    this.db
      .prepare(
        'UPDATE sync SET subscription=?,expiry=?,renew=renew-? WHERE subscription IS ?',
      )
      .run(result.id, until, renew, subscription);
  }

  private checkCursor(link: unknown): string {
    if (typeof link !== 'string' || !link.startsWith(graph + '/'))
      throw new Error('Unexpected delta URL');
    const url = new URL(link);
    // Graph may canonicalize the folder name into an opaque ID.
    const path = url.pathname.toLowerCase();
    const prefix = [
      '/v1.0' + this.user.toLowerCase() + '/mailfolders',
      "/v1.0/users('" + this.config.mailbox + "')/mailfolders",
    ].find((p) => path.startsWith(p));
    if (
      !prefix ||
      !/^(?:\/[^/]+|\('[^/']+'\))\/messages\/delta$/.test(
        path.slice(prefix.length),
      ) ||
      !url.search ||
      url.hash
    )
      throw new Error('Unexpected delta path');
    return link;
  }

  private async delta() {
    const initial =
      graph +
      this.user +
      '/mailFolders/inbox/messages/delta?$select=id,receivedDateTime';
    const enqueue = this.db.prepare(
      'INSERT OR IGNORE INTO messages(id,received) VALUES(?,?)',
    );
    // Bound each pass so even an initial full Inbox scan yields to renewal
    // and retries. An unfiltered scan avoids Graph's 5,000-item filter cap.
    for (let i = 0; i < 20; i++) {
      const { cursor } = this.sync();
      const response = await this.request(
        cursor ? this.checkCursor(cursor) : initial,
      );
      if (
        cursor &&
        !response.ok &&
        response.status >= 400 &&
        response.status < 500
      ) {
        const expired =
          response.status === 410 ||
          (await response.json().then(
            (body: unknown) => {
              const code = (body as { error?: { code?: unknown } })?.error
                ?.code;
              return (
                typeof code === 'string' &&
                code.toLowerCase() === 'syncstatenotfound'
              );
            },
            () => false,
          ));
        if (expired) {
          this.db.prepare('UPDATE sync SET cursor=NULL').run();
          continue;
        }
      }
      if (!response.ok) throw new Error('Delta failed');
      const page = (await response.json()) as Record<string, unknown>;
      const next = page['@odata.nextLink'],
        last = page['@odata.deltaLink'];
      if (!!next === !!last || !Array.isArray(page.value))
        throw new Error('Invalid delta page');
      const link = this.checkCursor(next ?? last);
      // IDs and the link that advances past them must survive together.
      this.db.transaction((items: Record<string, unknown>[]) => {
        for (const m of items) {
          if (m['@removed']) continue;
          const received = timestamp(m.receivedDateTime);
          if (received < this.config.start) continue;
          if (typeof m.id !== 'string' || !/^[a-z0-9_+=/-]+$/i.test(m.id))
            throw new Error('Invalid message ID');
          enqueue.run(m.id, received);
        }
        this.db.prepare('UPDATE sync SET cursor=?').run(link);
      })(page.value);
      if (last) return;
    }
  }

  private async process(row: Pending) {
    const url =
      graph + this.user + '/messages/' + encodeURIComponent(row.id) + '/$value';
    const raw = await readMime(await this.request(url));
    // If Graph renders different bytes later, never silently file a second
    // version or hand the host evidence different from the committed copy.
    const hash = createHash('sha256').update(raw).digest('hex');
    if (row.digest && row.digest !== hash) throw new Error('Changed MIME');
    this.db
      .prepare('UPDATE messages SET digest=? WHERE id=?')
      .run(hash, row.id);
    await deliver(raw, new Date(row.received), this.config.intake, this.fetch);
    this.db
      .prepare('UPDATE messages SET retry=NULL,digest=NULL WHERE id=?')
      .run(row.id);
  }

  async tick() {
    // A subscription outage must not prevent recovery from the Inbox.
    try {
      await this.subscribe();
    } catch {
      console.error('Graph subscription failed; retrying');
    }
    try {
      await this.delta();
    } catch {
      console.error('Graph Inbox synchronization failed; retrying');
    }
    const pending = this.db
      .prepare(
        'SELECT id,received,digest FROM messages WHERE retry<=? ORDER BY retry,received LIMIT 20',
      )
      .all(this.deps.now()) as Pending[];
    for (const row of pending) {
      try {
        await this.process(row);
      } catch {
        this.db
          .prepare('UPDATE messages SET retry=? WHERE id=?')
          .run(this.deps.now() + 60000, row.id);
        console.error(
          'Graph message pending; check mailbox availability and intake services',
        );
      }
    }
  }
}

export function notificationServer(reader: GraphReader, wake: () => void) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method !== 'POST' || url.pathname !== route) {
        res.writeHead(404).end();
        return;
      }
      const challenge = url.searchParams.get('validationToken');
      if (challenge) {
        res
          .writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
          })
          .end(challenge);
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const part of req) {
        length += part.length;
        if (length > 256 * 1024) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(part);
      }
      if (!reader.accept(JSON.parse(Buffer.concat(chunks).toString()))) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(202).end();
      wake();
    } catch {
      res.writeHead(400).end();
    }
  });
}
