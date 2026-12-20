import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createEsignRequest, parseEsignSigners, parseKeyTerms, resolveEsignRecord } from '../../src/routes/sponsorContracts';
import { recipientDefaults } from '../../src/sponsorContracts/recipientDetails';
import { DEFAULT_TOKEN_TTL_DAYS } from '../../src/sponsorContracts/types';

/** A readable title from a file name: "student-contract_v2.pdf" -> "Student contract v2". */
function titleFromFilename(filename: string): string {
  const words = filename.replace(/\.pdf$/i, '').replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Agreement';
}

/**
 * Fixture factory for tests that cover the signing lifecycle of an
 * already-issued document. The uploaded-PDF creation endpoint is removed:
 * new agreements are issued from Markdown templates. Tests that need an
 * issued document build one through the same internal issuer the SoW flow
 * uses, with the request shape the retired endpoint accepted.
 */
export async function createUploadedEsign(client: DynamoDBDocumentClient, body: Record<string, any>) {
  const signers = parseEsignSigners(body);
  if (typeof signers === 'string') return { statusCode: 400, body: JSON.stringify({ error: signers }) };
  const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
  if (typeof body.pdfBase64 !== 'string' || !body.pdfBase64) return { statusCode: 400, body: JSON.stringify({ error: 'pdfBase64 is required' }) };
  const pdfBytes = Buffer.from(body.pdfBase64, 'base64');
  if (pdfBytes.subarray(0, 5).toString('latin1') !== '%PDF-') return { statusCode: 400, body: JSON.stringify({ error: 'The file is not a PDF', code: 'not_a_pdf' }) };
  const keyTerms = parseKeyTerms(body.keyTerms);
  if (typeof keyTerms === 'string') return { statusCode: 400, body: JSON.stringify({ error: keyTerms }) };
  const ownerTemplate = await recipientDefaults(pdfBytes, true);
  const ownerSigns = body.ownerSigns === true || Boolean(ownerTemplate);
  if (ownerSigns && (signers.length !== 2 || body.alreadySignedBy !== undefined || !ownerTemplate)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Provide the two-party PDF template and list the recipient first and the approver second.' }) };
  }
  const alreadySignedBy = ownerSigns ? [] : Array.isArray(body.alreadySignedBy) && body.alreadySignedBy.length
    ? body.alreadySignedBy.filter((name: unknown) => typeof name === 'string' && name.trim()).map((name: string) => String(name).trim().slice(0, 200)).slice(0, 5)
    : [];
  const record = await resolveEsignRecord(client, body.recordId);
  if (record && 'statusCode' in record) return record;
  const title = (typeof body.title === 'string' && body.title.trim() ? body.title.trim()
    : record?.tuitionTitle ? record.tuitionTitle + ': Student Agreement' : titleFromFilename(filename)).slice(0, 200);
  const expiresDays = Number(body.expiresDays || DEFAULT_TOKEN_TTL_DAYS);
  const mode = body.linkOnly === true ? 'link' : body.send === true ? 'send' : 'dry-run';
  const event = { httpMethod: 'POST', path: '/api/contracts/esign', headers: {}, body: null } as any;
  return createEsignRequest(event, client, { bytes: pdfBytes, filename, title, keyTerms, alreadySignedBy, ownerSigns }, signers, { mode, expiresDays, record });
}
