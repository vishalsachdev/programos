import type { AdminAlertResult } from '../admin-alert.js';
import type { logDeliveryProblem } from '../audit-log.js';
import { getDatabase } from '../db.js';
import { outboundMessageId } from '../outbound-message-id.js';

// A DSN is mail, not a signed provider event. Record the claim against
// a real send, without changing provider status or authorizing any action.
// Use the outbox's existing lifetime. No extra copy of recipient data.
export function recordGraphReport(
  messageId: unknown,
  audit: typeof logDeliveryProblem,
): number {
  if (
    typeof messageId !== 'string' ||
    !/^<outreach-[0-9a-f]{32}@[a-z0-9.-]+>$/.test(messageId)
  )
    return 204;
  const rows = getDatabase()
    .prepare(
      "SELECT delivery_id,status,result_json FROM outbound_email_outbox WHERE status IN ('sent','claimed')",
    )
    .iterate() as Iterable<{
    delivery_id: string;
    status: string;
    result_json: string;
  }>;
  for (const row of rows) {
    if (outboundMessageId(row.delivery_id) !== messageId) continue;
    if (row.status === 'claimed') return 503;
    const result = JSON.parse(row.result_json);
    if (
      result?.status !== 'sent' ||
      typeof result.resendId !== 'string' ||
      !result.resendId
    )
      continue;
    const outcome = audit({
      type: 'graph-ndr',
      resendId: result.resendId,
      reason:
        'Mailbox reported non-delivery for ' + messageId + ' (unverified)',
    });
    return outcome === 'write-failed' ? 503 : 200;
  }
  return 204;
}

// What each reason class from the Graph reader means (inbound/graph/delivery.ts).
const graphReasons: Record<string, string> = {
  'too-large': 'it is larger than the intake size limit',
  empty: 'Graph returned it with no content',
  missing: 'it is no longer in the mailbox',
  changed: 'its content changed after the first try',
  refused: 'the host refused the intake payload',
  unavailable: 'Graph did not return it',
  'not-acknowledged':
    'the private Git host or this host did not acknowledge it',
};

// The reader stopped retrying one Graph message. Build the operator alert
// from its ID, reason class and receipt time only: no mail content, and no
// field the reader did not validate. Returns null for any other body.
export function graphFailureAlert(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { id, reason, received } = body as Record<string, unknown>;
  if (
    Object.keys(body).sort().join() !== 'id,reason,received' ||
    typeof id !== 'string' ||
    !/^[A-Za-z0-9_+=/-]{1,1024}$/.test(id) ||
    typeof reason !== 'string' ||
    !Object.hasOwn(graphReasons, reason) ||
    typeof received !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(received) ||
    new Date(received).toISOString() !== received
  )
    return null;
  return (
    'The Graph mailbox reader stopped retrying a message received ' +
    received +
    ' (' +
    reason +
    '): ' +
    graphReasons[reason] +
    '. The agent did not receive it. Find it in the shared mailbox and handle the request by hand. Graph message ID: ' +
    id
  );
}

// One alert per Graph message. The reader repeats an alert whose answer it
// lost or stopped waiting for (30 seconds), and an email alert can take
// longer. A send still running is shared; a finished one is recorded and
// kept as long as the reader keeps the message's ID (90 days).
const alertsRunning = new Map<string, Promise<AdminAlertResult>>();
const keepAlerts = 90 * 86_400_000;

export async function alertGraphFailureOnce(
  id: string,
  send: () => Promise<AdminAlertResult>,
): Promise<AdminAlertResult | 'already-sent'> {
  const db = getDatabase();
  if (db.prepare('SELECT 1 FROM graph_failure_alerts WHERE graph_id=?').get(id))
    return 'already-sent';
  let running = alertsRunning.get(id);
  if (!running) {
    running = send().then((result) => {
      // A transient failure is not recorded: the reader sends it again.
      if (result !== 'failed-transient') {
        const now = Date.now();
        db.prepare('DELETE FROM graph_failure_alerts WHERE alerted_at<?').run(
          now - keepAlerts,
        );
        db.prepare(
          'INSERT OR IGNORE INTO graph_failure_alerts(graph_id,alerted_at) VALUES(?,?)',
        ).run(id, now);
      }
      return result;
    });
    alertsRunning.set(id, running);
    running.finally(() => alertsRunning.delete(id)).catch(() => {});
  }
  return running;
}
