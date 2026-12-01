export function decodeMimeBody(mime: string): string {
  const bodyStart = mime.indexOf('\r\n\r\n');
  return Buffer.from(mime.slice(bodyStart + 4), 'base64').toString('utf8');
}
