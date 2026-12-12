import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { GraphAuth } from '../../src/foundry-auth.js';
import { readSettings } from '../src/settings.js';

export const route = '/graph-intake/notifications';
export const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Graph uses UTC DateTimeOffset with up to seven fractional digits.
// Require a millisecond-aligned cutoff, so truncation never rounds older mail up.
export function timestamp(value: unknown, cutoff = false): number {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(value) ||
    (cutoff && /\.\d{4}/.test(value))
  )
    throw new Error('Expected UTC timestamp');
  const ms = Date.parse(value);
  if (
    !Number.isFinite(ms) ||
    new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)
  )
    throw new Error('Invalid UTC timestamp');
  return ms;
}

export function graphSettings(env: NodeJS.ProcessEnv) {
  function required(key: string) {
    const value = env[key]?.trim();
    if (!value) throw new Error('Missing ' + key);
    return value;
  }
  function uuid(key: string) {
    const value = required(key);
    if (!guid.test(value)) throw new Error('Invalid ' + key);
    return value.toLowerCase();
  }
  const tenantId = uuid('GRAPH_TENANT_ID');
  const mailbox = uuid('GRAPH_MAILBOX_ID');
  const clientState = required('GRAPH_CLIENT_STATE');
  if (!/^[a-f0-9]{64}$/i.test(clientState))
    throw new Error('Expected 32 random bytes in hex for GRAPH_CLIENT_STATE');
  const url = new URL(required('GRAPH_NOTIFICATION_URL'));
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== route
  )
    throw new Error('Invalid GRAPH_NOTIFICATION_URL');
  const stateDir = required('GRAPH_STATE_DIR');
  if (!path.isAbsolute(stateDir))
    throw new Error('GRAPH_STATE_DIR must be absolute');
  if (env.GRAPH_CLIENT_SECRET)
    throw new Error('Graph application passwords are unsupported');
  let auth: GraphAuth;
  switch (required('GRAPH_MANAGED_IDENTITY')) {
    case '1':
      if (env.CONTAINER_NETWORK !== 'restricted' || env.GRAPH_CERTIFICATE_PATH)
        throw new Error(
          'Graph managed identity requires CONTAINER_NETWORK=restricted and no certificate',
        );
      auth = {
        managedIdentity: true,
        clientId: env.GRAPH_CLIENT_ID ? uuid('GRAPH_CLIENT_ID') : undefined,
      };
      break;
    case '0': {
      const file = required('GRAPH_CERTIFICATE_PATH');
      if (!path.isAbsolute(file))
        throw new Error('GRAPH_CERTIFICATE_PATH must be absolute');
      auth = {
        managedIdentity: false,
        tenantId,
        clientId: uuid('GRAPH_CLIENT_ID'),
        clientCertificatePath: file,
      };
      break;
    }
    default:
      throw new Error('GRAPH_MANAGED_IDENTITY must be 1 or 0');
  }
  const intake = readSettings({
    GITHUB_REPO: env.GITHUB_REPO,
    GITHUB_TOKEN: env.GITHUB_TOKEN,
    HOST_WEBHOOK_URL: env.HOST_WEBHOOK_URL,
    WEBHOOK_SECRET: env.WEBHOOK_SECRET,
    GIT_AUTHOR_EMAIL: required('INTAKE_GIT_AUTHOR_EMAIL'),
  });
  const host = new URL(intake.hostWebhookUrl);
  if (
    host.username ||
    host.password ||
    host.search ||
    host.hash ||
    host.pathname !== '/'
  )
    throw new Error('Use the host root for HOST_WEBHOOK_URL');
  return {
    tenantId,
    mailbox,
    auth,
    notificationUrl: url.href,
    clientState,
    stateDir,
    start: timestamp(required('GRAPH_START_AT'), true),
    intake,
  };
}
export type Config = ReturnType<typeof graphSettings>;

export function openState(config: Config, initialize: boolean) {
  const { stateDir, mailbox, tenantId, start, intake } = config;
  const dir = fs.lstatSync(stateDir);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw new Error('Use a private reader-owned state directory');
  const file = path.join(stateDir, 'reader.db');
  if (initialize) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== dir.uid ||
    stat.mode & 0o077
  )
    throw new Error('Unsafe reader database');
  const db = new Database(file, { fileMustExist: true, timeout: 1000 });
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    // Holding the lock prevents another instance racing a POST or a cursor update.
    db.exec('BEGIN EXCLUSIVE; COMMIT');
    const identity = JSON.stringify([
      tenantId,
      mailbox,
      start,
      intake.githubRepo,
      intake.hostWebhookUrl,
    ]);
    if (initialize)
      db.transaction(() => {
        db.exec(`CREATE TABLE sync (singleton INTEGER PRIMARY KEY CHECK (singleton=1),
        identity TEXT NOT NULL, cursor TEXT, subscription TEXT, expiry INTEGER, renew INTEGER DEFAULT 0, binding TEXT);
        CREATE TABLE messages(id TEXT PRIMARY KEY, received INTEGER NOT NULL, retry INTEGER DEFAULT 0, digest TEXT);
        CREATE INDEX due ON messages(retry);`);
        db.prepare('INSERT INTO sync(singleton,identity) VALUES(1,?)').run(
          identity,
        );
      })();
    if (!db.prepare('SELECT 1 FROM sync WHERE identity=?').get(identity))
      throw new Error('Graph mailbox, start time or destination changed');
    upgrade(db);
    const binding = createHash('sha256')
      .update(
        JSON.stringify([
          config.notificationUrl,
          config.clientState,
          config.auth.clientId,
        ]),
      )
      .digest('hex');
    // Never validate an old subscription with a replacement secret.
    db.prepare(
      'UPDATE sync SET subscription=NULL, expiry=NULL, binding=? WHERE binding IS NOT ?',
    ).run(binding, binding);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Columns added after the first release (issue 110). State initialized
// before them gains them here, with defaults that mean "nothing yet".
const added: Record<string, string[]> = {
  // delivered: count of messages delivered so far. floor: the receipt time
  // below which processed IDs were forgotten, and mail is no longer accepted.
  // pause: no message fetch before this time (Graph's Retry-After).
  sync: [
    'delivered INTEGER DEFAULT 0',
    'floor INTEGER DEFAULT 0',
    'pause INTEGER DEFAULT 0',
  ],
  // attempts: failures counted toward the limit. failures: all failures,
  // for the delay. mark: `delivered` at the last try. since: first failure.
  // failed: the reason, once retries ended. alerted: the host took the alert.
  messages: [
    'attempts INTEGER DEFAULT 0',
    'failures INTEGER DEFAULT 0',
    'mark INTEGER DEFAULT 0',
    'since INTEGER',
    'failed TEXT',
    'alerted INTEGER DEFAULT 0',
  ],
};

function upgrade(db: Database.Database) {
  db.transaction(() => {
    for (const [table, columns] of Object.entries(added)) {
      const have = new Set(
        (
          db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
        ).map((c) => c.name),
      );
      for (const column of columns)
        if (!have.has(column.split(' ')[0]))
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    }
  })();
}
