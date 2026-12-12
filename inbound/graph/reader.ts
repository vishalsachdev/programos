import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { FetchLike } from '../src/github.js';
import { openState, route, timestamp, guid, type Config } from './state.js';
import {
  deliver,
  GraphFailure,
  messageReasons,
  readMime,
  sendAlert,
  type Reason,
} from './delivery.js';
export { graphSettings } from './state.js';

const graph = 'https://graph.microsoft.com/v1.0';
const minute = 60000;
const day = 86400000;
// Retry limits (issue 110; docs/graph-intake.md, "When a message cannot be
// processed"). A failure that belongs to the message counts every time. A
// failure that can be an outage counts only when another message was
// delivered since the last try, so an outage spends no attempts.
export const limits = {
  messageAttempts: 3,
  outageAttempts: 8,
  // An outage-class failure with no delivery in between still ends here.
  failingFor: 7 * day,
  maxDelay: 60 * minute,
  // Processed IDs are forgotten after this; mail received earlier is then
  // never accepted again, so a full Inbox rescan cannot deliver it twice.
  retention: 90 * day,
};
type Sync = {
  cursor: string | null;
  subscription: string | null;
  expiry: number | null;
  renew: number;
  delivered: number;
  floor: number;
  pause: number;
};
type Pending = {
  id: string;
  received: number;
  digest: string | null;
  attempts: number;
  failures: number;
  mark: number;
  since: number | null;
};
const permanent = new Set<Reason>(messageReasons);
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

  // Returns true once the scan reached the end of the Inbox changes.
  private async delta(): Promise<boolean> {
    const initial =
      graph +
      this.user +
      '/mailFolders/inbox/messages/delta?$select=id,receivedDateTime';
    const enqueue = this.db.prepare(
      'INSERT OR IGNORE INTO messages(id,received,mark) VALUES(?,?,(SELECT delivered FROM sync))',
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
      // Mail older than the forgotten IDs is refused like mail before the start.
      const cutoff = Math.max(this.config.start, this.sync().floor);
      this.db.transaction((items: Record<string, unknown>[]) => {
        for (const m of items) {
          if (m['@removed']) continue;
          const received = timestamp(m.receivedDateTime);
          if (received < cutoff) continue;
          if (typeof m.id !== 'string' || !/^[a-z0-9_+=/-]+$/i.test(m.id))
            throw new Error('Invalid message ID');
          enqueue.run(m.id, received);
        }
        this.db.prepare('UPDATE sync SET cursor=?').run(link);
      })(page.value);
      if (last) return true;
    }
    return false;
  }

  // Throws a GraphFailure naming why the message could not be processed.
  private async process(row: Pending) {
    const url =
      graph + this.user + '/messages/' + encodeURIComponent(row.id) + '/$value';
    const raw = await classify('unavailable', async () => {
      const response = await this.request(url);
      // Graph throttles per app and mailbox and may say how long to wait.
      if (response.status === 429 || response.status === 503) {
        await response.body?.cancel().catch(() => {});
        throw new GraphFailure(
          'unavailable',
          retryAfter(response, this.deps.now()),
        );
      }
      return readMime(response);
    });
    // If Graph renders different bytes later, never silently file a second
    // version or hand the host evidence different from the committed copy.
    const hash = createHash('sha256').update(raw).digest('hex');
    if (row.digest && row.digest !== hash) throw new GraphFailure('changed');
    this.db
      .prepare('UPDATE messages SET digest=? WHERE id=?')
      .run(hash, row.id);
    await classify('not-acknowledged', () =>
      deliver(raw, new Date(row.received), this.config.intake, this.fetch),
    );
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE messages SET retry=NULL,digest=NULL WHERE id=?')
        .run(row.id);
      this.db.prepare('UPDATE sync SET delivered=delivered+1').run();
    })();
  }

  // Count one failure: schedule the next try, or end retries for good.
  // Returns true when the failure can be an outage.
  private failed(row: Pending, reason: Reason): boolean {
    const now = this.deps.now();
    const outage = !permanent.has(reason);
    const { delivered } = this.sync();
    const attempts = row.attempts + (!outage || delivered > row.mark ? 1 : 0);
    const failures = row.failures + 1;
    const since = row.since ?? now;
    const end = outage
      ? attempts >= limits.outageAttempts || now - since >= limits.failingFor
      : attempts >= limits.messageAttempts;
    if (end) {
      this.db
        .prepare(
          'UPDATE messages SET retry=NULL,digest=NULL,attempts=?,failures=?,since=?,failed=?,alerted=0 WHERE id=?',
        )
        .run(attempts, failures, since, reason, row.id);
      console.error('Graph message failed (' + reason + '); alerting');
    } else {
      const delay = Math.min(minute * 2 ** (failures - 1), limits.maxDelay);
      this.db
        .prepare(
          'UPDATE messages SET retry=?,attempts=?,failures=?,since=?,mark=? WHERE id=?',
        )
        .run(now + delay, attempts, failures, since, delivered, row.id);
      console.error('Graph message pending (' + reason + '); retrying');
    }
    return outage;
  }

  // Alerts the host has not taken yet. Stop at the first refusal: the host
  // is likely down, and the next pass tries again.
  private async alert() {
    const due = this.db
      .prepare(
        'SELECT id,failed,received FROM messages WHERE failed IS NOT NULL AND alerted=0 LIMIT 20',
      )
      .all() as { id: string; failed: Reason; received: number }[];
    for (const { id, failed, received } of due) {
      let ok = false;
      try {
        ok = await sendAlert(
          { id, reason: failed, received: new Date(received).toISOString() },
          this.config.intake,
          this.fetch,
        );
      } catch {}
      if (!ok) {
        console.error('Graph failure alert not acknowledged; retrying');
        return;
      }
      this.db.prepare('UPDATE messages SET alerted=1 WHERE id=?').run(id);
    }
  }

  // Forget finished IDs received before the retention window, and raise the
  // acceptance floor to match in the same transaction.
  private trim() {
    const floor = Math.max(
      this.sync().floor,
      this.deps.now() - limits.retention,
    );
    this.db.transaction(() => {
      this.db
        .prepare(
          'DELETE FROM messages WHERE received<? AND retry IS NULL AND (failed IS NULL OR alerted=1)',
        )
        .run(floor);
      this.db.prepare('UPDATE sync SET floor=?').run(floor);
    })();
  }

  async tick() {
    // A subscription outage must not prevent recovery from the Inbox.
    try {
      await this.subscribe();
    } catch {
      console.error('Graph subscription failed; retrying');
    }
    let scanned = false;
    try {
      scanned = await this.delta();
    } catch {
      console.error('Graph Inbox synchronization failed; retrying');
    }
    const now = this.deps.now();
    const pending =
      this.sync().pause > now
        ? []
        : (this.db
            .prepare(
              'SELECT id,received,digest,attempts,failures,mark,since FROM messages WHERE retry<=? ORDER BY retry,received LIMIT 20',
            )
            .all(now) as Pending[]);
    for (const row of pending) {
      try {
        await this.process(row);
      } catch (error) {
        const failure =
          error instanceof GraphFailure
            ? error
            : new GraphFailure('unavailable');
        if (failure.wait)
          this.db
            .prepare('UPDATE sync SET pause=?')
            .run(this.deps.now() + failure.wait);
        // One try per pass during an outage, so it cannot spend every
        // pending message's attempts at once.
        if (this.failed(row, failure.reason)) break;
      }
    }
    await this.alert();
    // Never raise the 90-day line in the middle of a scan: a later page can
    // still hold mail that was received before it.
    if (scanned) this.trim();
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

// Retry-After in seconds or as an HTTP date, at most the longest delay.
function retryAfter(response: Response, now: number): number {
  const value = response.headers.get('retry-after')?.trim() ?? '';
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, limits.maxDelay) : 0;
}

async function classify<T>(fallback: Reason, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    throw error instanceof GraphFailure ? error : new GraphFailure(fallback);
  }
}
