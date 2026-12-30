import assert from 'node:assert/strict';
import { test } from 'node:test';

import { erasureDeliveryProblem } from '../src/emailQueue/erasureDelivery';
import type { EmailQueueItem } from '../src/emailQueue/model';

const token = 'A'.repeat(43);
const link = 'https://datatalks.club/privacy/export/#' + token;

function confirmation(changes: Partial<EmailQueueItem['content']> = {}): EmailQueueItem {
  return {
    idempotencyKey: 'privacy-erasure-synthetic',
    content: {
      threadId: 'original-thread', recipients: [{ email: 'recipient@example.invalid' }], cc: [], bcc: [],
      text: 'Synthetic confirmation\n\n' + link, html: `<p><a href="${link}">Download</a></p>`,
      ...changes,
    },
  } as EmailQueueItem;
}

test('erasure confirmation checks the link by POST with no credential in the URL', async () => {
  const result = await erasureDeliveryProblem(confirmation(), async (url, init) => {
    assert.equal(url, 'https://datatalks.club/privacy/export/check');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal((init?.body as URLSearchParams).get('token'), token);
    return Response.json({ name: 'your-data.json', size: 31 });
  });
  assert.equal(result, null);
});

test('legacy attachments and edited erasure envelopes are refused before contacting the website', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 500 });
  };
  const attached = confirmation({ attachments: [{ fileId: 'old-file' }] } as Partial<EmailQueueItem['content']>);
  assert.equal((await erasureDeliveryProblem(attached, fetchImpl))?.code, 'invalid_erasure_delivery');
  assert.equal((await erasureDeliveryProblem(confirmation({ text: 'No link' }), fetchImpl))?.code, 'invalid_erasure_delivery');
  assert.equal(await erasureDeliveryProblem({ ...attached, idempotencyKey: 'unrelated-item' }, fetchImpl), null);
  assert.equal(calls, 0);
});

test('expiry and website failure block an erasure send', async () => {
  assert.equal((await erasureDeliveryProblem(confirmation(), async () => new Response(null, { status: 410 })))?.code, 'erasure_link_expired');
  assert.equal((await erasureDeliveryProblem(confirmation(), async () => {
    throw new Error('test network error');
  }))?.code, 'erasure_link_unavailable');
});
