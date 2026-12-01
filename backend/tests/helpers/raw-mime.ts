import assert from 'node:assert/strict';

export function decodeMimeBody(mime: string, contentType = 'text/plain'): string {
  const boundary = mime.match(/^Content-Type: multipart\/alternative; boundary="([^"]+)"\r$/m)?.[1];
  assert.ok(boundary, 'Missing multipart/alternative boundary');
  const sections = mime.split(`--${boundary}`);
  assert.equal(sections.at(-1), '--\r\n');
  const part = sections.find(section => section.startsWith(`\r\nContent-Type: ${contentType}; charset="UTF-8"\r\n`));
  assert.ok(part, `Missing ${contentType} part`);
  const [headers, body] = part.split('\r\n\r\n');
  assert.match(headers, /\r\nContent-Transfer-Encoding: base64$/);
  assert.ok(body.trimEnd().split('\r\n').every(line => /^[A-Za-z0-9+/=]{1,76}$/.test(line)));
  return Buffer.from(body, 'base64').toString('utf8');
}
