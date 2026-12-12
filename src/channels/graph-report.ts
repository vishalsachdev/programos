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
