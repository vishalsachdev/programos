import { createHash } from 'crypto';
import { BOT_MAIL_DOMAIN } from './instance-identity.js';

export function outboundMessageId(deliveryId: string): string {
  const token = createHash('sha256')
    .update(deliveryId)
    .digest('hex')
    .slice(0, 32);
  return `<outreach-${token}@${BOT_MAIL_DOMAIN}>`;
}
