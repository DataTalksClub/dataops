import type { EmailQueueItem } from './model';

const LINK = /https:\/\/datatalks\.club\/privacy\/export\/#([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;
const CHECK_URL = 'https://datatalks.club/privacy/export/check';

/** Check the recipient link again before an approved privacy confirmation leaves the queue. */
export async function erasureDeliveryProblem(item: EmailQueueItem, fetchImpl: typeof fetch = fetch) {
  if (!item.idempotencyKey.startsWith('privacy-erasure-')) return null;
  const { content } = item;
  const match = LINK.exec(content.text);
  const [link, token] = match ?? [];
  if (!token || !content.html.includes(`href="${link}"`) || !content.threadId ||
      content.recipients.length !== 1 || content.cc.length || content.bcc.length || content.attachments?.length) {
    return { code: 'invalid_erasure_delivery', message: 'An erasure confirmation requires one recipient, its original thread, and a download link without attachments.' };
  }
  try {
    const response = await fetchImpl(CHECK_URL, {
      method: 'POST',
      body: new URLSearchParams({ token }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 410) {
      return { code: 'erasure_link_expired', message: 'The erasure download link has expired.' };
    }
    if (response.ok && response.headers.get('Content-Type')?.startsWith('application/json')) {
      const file = await response.json();
      if (file?.name === 'your-data.json' && Number.isSafeInteger(file.size) && file.size > 0) return null;
    }
  } catch {
    // Network exceptions can include request details. Keep the queue failure generic.
  }
  return { code: 'erasure_link_unavailable', message: 'The erasure download link could not be verified.' };
}
