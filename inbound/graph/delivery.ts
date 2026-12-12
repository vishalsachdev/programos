import PostalMime from 'postal-mime';
import type { FetchLike } from '../src/github.js';
import { postToHost } from '../src/host.js';
import { commit } from '../src/intake.js';
import { DEFAULT_MAX_MESSAGE_BYTES, type Settings } from '../src/settings.js';

export async function readMime(response: Response) {
  if (response.status !== 200 || !response.body)
    throw new Error('MIME fetch failed');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stream = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > DEFAULT_MAX_MESSAGE_BYTES) throw new Error('MIME too large');
      chunks.push(value);
    }
  } finally {
    await stream.cancel();
  }
  if (!size) throw new Error('Empty message');
  return Buffer.concat(chunks);
}

// A delivery report is evidence about a send, never a request. Only look
// inside the machine-readable parts, never search quoted text or the subject.
async function report(raw: Uint8Array): Promise<{ messageId?: string } | null> {
  const parsed = await PostalMime.parse(raw, {
    forceRfc822Attachments: true,
    attachmentEncoding: 'utf8',
  });
  if (
    !parsed.headers.some(
      (h) => h.key === 'content-type' && /^multipart\/report\b/i.test(h.value),
    )
  )
    return null;
  const status = parsed.attachments.find(
    (a) => a.mimeType === 'message/delivery-status',
  );
  if (
    !status ||
    !/^Action:[ \t]*failed[ \t]*\r?$/im.test(String(status.content))
  )
    return {};
  const original = parsed.attachments.find((a) =>
    ['message/rfc822', 'text/rfc822-headers'].includes(a.mimeType),
  );
  const headers = original
    ? String(original.content).split(/\r?\n\r?\n/, 1)[0]
    : '';
  const returned = /^Message-ID:[ \t]*(<[^<>\s]+>)/im.exec(headers)?.[1];
  const machine = /^Original-Message-ID:[ \t]*(<[^<>\s]+>)/im.exec(
    String(status.content),
  )?.[1];
  return { messageId: returned ?? machine };
}

export async function deliver(
  raw: Uint8Array,
  received: Date,
  settings: Settings,
  fetchFn: FetchLike,
) {
  const failure = await report(raw);
  if (failure) {
    if (!failure.messageId) {
      console.warn('Graph report without a matching failure identifier');
      return;
    }
    const response = await fetchFn(
      new URL('/graph-intake/ndr', settings.hostWebhookUrl).href,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + settings.webhookSecret,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(failure),
      },
    );
    if (!response.ok) throw new Error('Delivery report not acknowledged');
    if (response.status === 204)
      console.warn('Graph report did not match a retained send');
    return;
  }
  // No independent SMTP envelope or trusted authentication result in Graph.
  const payload = await commit(settings, raw, { from: '', to: '' }, received, {
    fetch: fetchFn,
    now: () => received,
  });
  if ((await postToHost(settings, payload, fetchFn)).kind !== 'delivered')
    throw new Error('Intake not acknowledged');
}
