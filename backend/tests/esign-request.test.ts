import { getContract, updateContract } from '../src/db/sponsorContracts';
import { reserveRecovery } from '../src/sponsorContracts/linkRecovery';
import { decodeMimeBody } from './helpers/raw-mime';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_BOOKKEEPING } from '../src/db/tableNames';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { createUserWithId } from '../src/db/users';
import { setContractEmailDepsForTests } from '../src/sponsorContracts/emailDelivery';
import { sha256Hex } from '../src/sponsorContracts/pdf';
import { extractPdfAgreementBlocks } from '../src/documents/pdfAgreementBlocks';
import { listDealAttachments } from '../src/db/dealAttachments';
import { createUploadedEsign } from './helpers/esign-fixture';

const USER_ID = '00000000-0000-0000-0000-00000000000d';
// Test signer: never a real address. The mail transport is a fake, so nothing leaves the process.
const TEST_SIGNER = 'dev@example.test';

const invoke = (method: string, path: string, body?: unknown) => {
  const url = new URL(path, 'http://esign.test');
  return handler({ httpMethod: method, path: url.pathname, headers: {}, queryStringParameters: Object.fromEntries(url.searchParams), body: body === undefined ? null : JSON.stringify(body) }, {});
};
const data = (response: any) => JSON.parse(response.body);

async function samplePdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const regular = pdf.embedStandardFont(StandardFonts.Helvetica);
  const bold = pdf.embedStandardFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([595.28, 841.89]);
  page.drawText('Test Honorarvertrag', { x: 50, y: 780, font: bold, size: 14 });
  page.drawText('1. Scope of Services', { x: 50, y: 750, font: bold, size: 11.5 });
  page.drawText('Honorarvertrag - pre-signed on behalf of DataTalks.Club.', { x: 50, y: 728, font: regular, size: 10 });
  page.drawText('- Prepare and deliver two workshop sessions;', { x: 50, y: 708, font: regular, size: 10 });
  page.drawText('- Provide written exercise solutions for participants.', { x: 50, y: 692, font: regular, size: 10 });
  return Buffer.from(await pdf.save());
}

describe('esign request', () => {
  let client: DynamoDBDocumentClient;
  const sentMail: any[] = [];
  // Gmail sends that fail (HTTP 503) before sends succeed again.
  let gmailFailures = 0;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, USER_ID, { name: 'Esign Tester', email: 'staff@example.test', role: 'admin' });
    process.env.DAPIER_API_TOKEN = 'test-token';
    setContractEmailDepsForTests({ fetchImpl: (async (url: any, init: any) => {
      if (String(url).includes('/api/agent/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (gmailFailures > 0) { gmailFailures -= 1; return new Response('unavailable', { status: 503 }); }
      sentMail.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'gmail-' + sentMail.length }), { status: 200 });
    }) as any, retryDelaysMs: [0, 0] });
  });
  after(stopLocal);

  it('is a dry run unless send is true: nothing stored, nothing emailed', async () => {
    const pdf = await samplePdf();
    const response = await createUploadedEsign(client, { filename: 'contract.pdf', pdfBase64: pdf.toString('base64'), signers: [{ email: TEST_SIGNER }] });
    assert.equal(response.statusCode, 200, response.body);
    const body = data(response);
    assert.equal(body.dryRun, true);
    assert.equal(body.document.sha256, sha256Hex(pdf));
    assert.equal(body.document.pages, 1);
    assert.equal(sentMail.length, 0);
    const list = data(await invoke('GET', '/api/contracts'));
    assert.equal(list.items.length, 0);
  });

  it('rejects non-PDFs, bad signers and unknown records', async () => {
    const pdf = (await samplePdf()).toString('base64');
    assert.equal((await createUploadedEsign(client, { filename: 'a.pdf', pdfBase64: pdf, signers: [{ email: 'nope' }] })).statusCode, 400);
    assert.equal((await createUploadedEsign(client, { filename: 'a.pdf', pdfBase64: Buffer.from('hello').toString('base64'), signers: [{ email: TEST_SIGNER }] })).statusCode, 400);
    assert.equal((await createUploadedEsign(client, { filename: 'a.pdf', pdfBase64: pdf, signers: [{ email: TEST_SIGNER }], recordId: 'missing-record' })).statusCode, 422);
    assert.equal(sentMail.length, 0);
  });

  it('send creates the request, emails only the external signer, and the signed PDF + audit land on the deal', async () => {
    const organization = data(await invoke('POST', '/api/sponsor-crm/organizations', { displayName: 'Davy Test' }));
    const deal = data(await invoke('POST', '/api/sponsor-crm/deals', { organizationId: organization.id, status: 'open' }));
    const pdf = await samplePdf();
    const created = await createUploadedEsign(client, {
      filename: 'contract.pdf', pdfBase64: pdf.toString('base64'), title: 'Test Honorarvertrag', signers: [{ email: TEST_SIGNER, name: 'Test Signer' }], recordId: deal.id, send: true,
    });
    assert.equal(created.statusCode, 201, created.body);
    const request = data(created);
    assert.equal(request.status, 'sent');
    assert.equal(request.emailDelivery.state, 'sent');
    assert.equal(request.emailDelivery.to, TEST_SIGNER);
    assert.equal(sentMail.length, 1, 'only one email: the external signer');
    assert.doesNotMatch(JSON.stringify(sentMail[0]), /already signed by/i);
    assert.deepEqual(request.contract.document.alreadySignedBy, []);
    assert.ok(request.link.includes('/contracts/' + request.id + '?token='));
    assert.equal(request.contract.signers.length, 1);
    assert.equal(request.contract.signers[0].role, 'external');
    assert.equal(request.contract.signers[0].tokenHash, undefined);
    assert.equal(request.contract.document.source, undefined);
    // One request read by id names the record it belongs to, so a screen can link to it.
    const read = data(await invoke('GET', '/api/contracts/' + request.id));
    assert.deepEqual(read.parent, { kind: 'deal', id: deal.id, name: 'Davy Test' });
    assert.equal(read.id, request.id);

    const token = new URL(request.link).searchParams.get('token');
    process.env.SKIP_AUTH = 'false';
    try {
      const view = await invoke('GET', '/api/contracts/' + request.id + '/signing?token=' + token);
      assert.equal(view.statusCode, 200, view.body);
      const viewed = data(view);
      assert.equal(viewed.contract.status, 'viewed');
      assert.equal(viewed.contract.document.title, 'Test Honorarvertrag');
      assert.ok(Array.isArray(viewed.agreementBlocks) && viewed.agreementBlocks.length >= 4, 'extracts semantic HTML blocks from the PDF');
      assert.deepEqual(viewed.agreementBlocks[0], { type: 'h3', text: 'Test Honorarvertrag' });
      assert.deepEqual(viewed.agreementBlocks[1], { type: 'h4', text: '1. Scope of Services' });
      assert.ok(viewed.agreementBlocks.some((block: any) => block.type === 'p' && block.text.includes('Honorarvertrag - pre-signed')));
      assert.ok(viewed.agreementBlocks.some((block: any) => block.type === 'ul' && block.items.length === 2));
      const original = await invoke('GET', '/api/contracts/' + request.id + '/signing?pdf=1&token=' + token);
      assert.equal(original.statusCode, 200);
      assert.equal(sha256Hex(Buffer.from(original.body, 'base64')), sha256Hex(pdf));
      const signed = await invoke('POST', '/api/contracts/' + request.id + '/sign', { token, typedName: 'Test Signer', consent: true });
      assert.equal(signed.statusCode, 200, signed.body);
      assert.equal(data(signed).contract.status, 'signed');
      // After signing, the page still renders the agreement text cleanly without leaking raw audit-page IP/User-Agent lines.
      const afterSignView = data(await invoke('GET', '/api/contracts/' + request.id + '/signing?token=' + token));
      assert.deepEqual(afterSignView.agreementBlocks, viewed.agreementBlocks);
    } finally {
      process.env.SKIP_AUTH = 'true';
    }

    const status = data(await invoke('GET', '/api/contracts/' + request.id));
    assert.equal(status.status, 'signed');
    assert.ok(status.signedPdf.sha256);
    assert.ok(status.recordAttachmentId, 'signed PDF attached to the deal');
    const signedResponse = await invoke('GET', '/api/contracts/' + request.id + '/pdf');
    const signedBytes = Buffer.from(signedResponse.body, 'base64');
    assert.equal(sha256Hex(signedBytes), status.signedPdf.sha256);
    const signedDoc = await PDFDocument.load(signedBytes);
    assert.ok(signedDoc.getPageCount() >= 2, 'original page plus certificate page');
    const verify = data(await invoke('POST', '/api/contracts/' + request.id + '/verify'));
    assert.equal(verify.intact, true);
    const audit = data(await invoke('GET', '/api/contracts/' + request.id + '/audit'));
    for (const action of ['created', 'sent', 'viewed', 'signed', 'completed']) assert.ok(audit.items.some((event: any) => event.action === action), action);
    const attachments = await listDealAttachments(client, deal.id);
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].checksum, 'sha256:' + status.signedPdf.sha256);
    // The signing link, then the signed copy: both to the external signer only.
    assert.equal(sentMail.length, 2);
    for (const mail of sentMail) assert.match(Buffer.from(mail.raw, 'base64url').toString('utf8'), new RegExp('^To: ' + TEST_SIGNER.replace(/\./g, '\\.') + '$', 'm'));
    assert.ok(audit.items.some((event: any) => event.action === 'signed_copy_sent'), 'signed_copy_sent');
  });

  it('accepts a tuition-agreement record in dry-run and attaches the signed PDF + audit trail + SHA-256 to TUITION#<id> evidence on completion', async () => {
    const mailCountBefore = sentMail.length;
    const tuitionCreated = await invoke('POST', '/api/tuition', {
      studentName: 'Synthetic Tuition Student',
      title: 'Product Shipping with AI Cohort 1',
      trigger: 'Installment schedule per signed agreement',
      status: 'conditional',
      amount: '1200',
      currency: 'EUR',
    });
    assert.equal(tuitionCreated.statusCode, 201, tuitionCreated.body);
    const agreement = data(tuitionCreated);
    const pdf = await samplePdf();

    // Without --title the signer sees the agreement's human title, never the file name.
    const untitled = data(await createUploadedEsign(client, {
      filename: 'student-contract-test.pdf', pdfBase64: pdf.toString('base64'), signers: [{ email: TEST_SIGNER }], recordId: agreement.id,
    }));
    assert.equal(untitled.document.title, 'Product Shipping with AI Cohort 1: Student Agreement');
    const unlinked = data(await createUploadedEsign(client, {
      filename: 'student-contract_test.pdf', pdfBase64: pdf.toString('base64'), signers: [{ email: TEST_SIGNER }],
    }));
    assert.equal(unlinked.document.title, 'Student contract test');
    assert.equal((await createUploadedEsign(client, {
      filename: 'a.pdf', pdfBase64: pdf.toString('base64'), signers: [{ email: TEST_SIGNER }], keyTerms: { summaryUrl: 'http://example.test/summary' },
    })).statusCode, 400);

    const dryRun = await createUploadedEsign(client, {
      filename: 'tuition-agreement.pdf',
      pdfBase64: pdf.toString('base64'),
      title: 'Student Tuition Agreement',
      signers: [{ email: TEST_SIGNER, name: 'Synthetic Tuition Student' }],
      recordId: agreement.id,
    });
    assert.equal(dryRun.statusCode, 200, dryRun.body);
    const dryBody = data(dryRun);
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.document.recordId, agreement.id);
    assert.equal(dryBody.document.recordKind, 'tuition-agreement');
    assert.equal(sentMail.length, mailCountBefore, 'dry run must not send email');

    const created = await createUploadedEsign(client, {
      filename: 'tuition-agreement.pdf',
      pdfBase64: pdf.toString('base64'),
      title: 'Student Tuition Agreement',
      signers: [{ email: TEST_SIGNER, name: 'Synthetic Tuition Student' }],
      recordId: agreement.id,
      keyTerms: { option: 'Option B: pay after you get a job', courseDates: '12 January to 6 April 2027', condition: 'Pay 10% of the first year salary increase', summaryUrl: 'https://example.test/summary', nextSteps: '' },
      send: true,
    });
    assert.equal(created.statusCode, 201, created.body);
    const request = data(created);
    assert.equal(request.status, 'sent');
    assert.equal(request.contract.recordId, agreement.id);
    assert.equal(request.contract.recordKind, 'tuition-agreement');
    assert.equal(sentMail.length, mailCountBefore + 1);
    assert.ok(request.link.includes('/contracts/' + request.id + '?token='));

    const token = new URL(request.link).searchParams.get('token');
    const savedAuthEnv = {
      AUTH_BASE_URL: process.env.AUTH_BASE_URL,
      AUTH_ISSUER: process.env.AUTH_ISSUER,
      AUTH_CLIENT_ID: process.env.AUTH_CLIENT_ID,
      AUTH_CALLBACK_URL: process.env.AUTH_CALLBACK_URL,
      AUTH_LOGOUT_URL: process.env.AUTH_LOGOUT_URL,
    };
    process.env.SKIP_AUTH = 'false';
    process.env.AUTH_BASE_URL = 'https://auth.example.test';
    process.env.AUTH_ISSUER = 'https://auth.example.test';
    process.env.AUTH_CLIENT_ID = 'test-client';
    process.env.AUTH_CALLBACK_URL = 'https://portal.example.test/auth/callback';
    process.env.AUTH_LOGOUT_URL = 'https://portal.example.test/login';
    try {
      const view = await invoke('GET', '/api/contracts/' + request.id + '/signing?token=' + token);
      assert.equal(view.statusCode, 200, view.body);
      assert.equal(data(view).contract.status, 'viewed');
      assert.deepEqual(data(view).contract.document.keyTerms, { option: 'Option B: pay after you get a job', courseDates: '12 January to 6 April 2027', condition: 'Pay 10% of the first year salary increase', summaryUrl: 'https://example.test/summary' });
      const embedded = await invoke('GET', '/api/contracts/' + request.id + '/signing?pdf=1&token=' + token);
      assert.match(String(embedded.headers?.['Content-Disposition']), /^inline;/);
      const download = await invoke('GET', '/api/contracts/' + request.id + '/signing?pdf=1&download=1&token=' + token);
      assert.match(String(download.headers?.['Content-Disposition']), /^attachment;/);
      for (const attempt of [{ token }, { token, typedName: 'Test Signer' }, { token, typedName: '  ', consent: true }]) {
        const refused = await invoke('POST', '/api/contracts/' + request.id + '/sign', attempt);
        assert.equal(refused.statusCode, 400, refused.body);
        assert.equal(data(refused).code, 'signature_consent_required');
      }
      const signed = await invoke('POST', '/api/contracts/' + request.id + '/sign', { token, typedName: 'Test Signer', consent: true });
      assert.equal(signed.statusCode, 200, signed.body);
      assert.equal(data(signed).contract.status, 'signed');
      assert.equal(data(signed).contract.signers[0].typedName, 'Test Signer');
      // The signer gets the signed copy by email, with the signed PDF attached.
      assert.equal(data(signed).contract.signers[0].signedCopyEmailState, 'sent');
      const copyMail = Buffer.from(sentMail[sentMail.length - 1].raw, 'base64url').toString('utf8');
      assert.match(copyMail, new RegExp('To: ' + TEST_SIGNER.replace(/\./g, '\\.')));
      assert.match(copyMail, /Subject: DataTalks\.Club - signed copy: /);
      assert.match(copyMail, /Content-Type: multipart\/mixed/);
      const attached = copyMail.match(/Content-Disposition: attachment; filename="[^"]+-signed\.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+\/=\r\n]+?)\r\n--/);
      assert.ok(attached, 'signed PDF attachment');
      assert.equal(sha256Hex(Buffer.from(attached![1].replace(/\r\n/g, ''), 'base64')), data(signed).contract.signedPdf.sha256);
      // After completion the same link serves the signed copy.
      const signedCopy = await invoke('GET', '/api/contracts/' + request.id + '/signing?pdf=1&token=' + token);
      assert.equal(signedCopy.statusCode, 200);
      assert.equal(sha256Hex(Buffer.from(signedCopy.body, 'base64')), data(signed).contract.signedPdf.sha256);
    } finally {
      process.env.SKIP_AUTH = 'true';
      for (const [k, v] of Object.entries(savedAuthEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const status = data(await invoke('GET', '/api/contracts/' + request.id));
    assert.equal(status.status, 'signed');
    assert.equal(status.recordId, agreement.id);
    assert.equal(status.recordKind, 'tuition-agreement');
    assert.equal(status.recordAttachmentId, 'esign-' + request.id);
    assert.ok(status.signedPdf.sha256);

    const verify = data(await invoke('POST', '/api/contracts/' + request.id + '/verify'));
    assert.equal(verify.intact, true);

    // Existing evidence can have a persisted URL from an older API namespace.
    await client.send(new UpdateCommand({
      TableName: TABLE_BOOKKEEPING,
      Key: { PK: 'TUITION#' + agreement.id, SK: 'ESIGN#' + request.id },
      UpdateExpression: 'SET pdfPath = :oldPath',
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: { ':oldPath': '/retired-contract-pdf' },
    }));
    const tuitionAfter = data(await invoke('GET', '/api/tuition/' + agreement.id));
    assert.equal(tuitionAfter.evidence.length, 1);
    const evidence = tuitionAfter.evidence[0];
    assert.equal(evidence.id, 'esign-' + request.id);
    assert.equal(evidence.sourceKind, 'ESIGN_SIGNED_PDF');
    assert.equal(evidence.contractId, request.id);
    assert.equal(evidence.filename, 'tuition-agreement-signed.pdf');
    assert.equal(evidence.sha256, status.signedPdf.sha256);
    assert.equal(evidence.checksum, 'sha256:' + status.signedPdf.sha256);
    assert.equal(evidence.pdfPath, '/api/contracts/' + request.id + '/pdf');
    assert.equal(evidence.signers.length, 1);
    assert.equal(evidence.signers[0].email, TEST_SIGNER);
    assert.ok(evidence.signers[0].signedAt);
    for (const action of ['created', 'sent', 'viewed', 'signed', 'completed']) {
      assert.ok(evidence.auditTrail.some((event: any) => event.action === action), 'audit trail has ' + action);
    }

    const signedResponse = await invoke('GET', evidence.pdfPath);
    assert.equal(signedResponse.statusCode, 200);
    assert.equal(sha256Hex(Buffer.from(signedResponse.body, 'base64')), evidence.sha256);
  });

  it('extracts text across every page of a long PDF and retries the signed copy email until it is sent, keeping the outcome on the signer', async () => {
    const long = await PDFDocument.create();
    for (let index = 1; index <= 65; index += 1) long.addPage().drawText('Clause ' + index + ' of the long agreement.');
    const pdf = Buffer.from(await long.save());
    const created = data(await createUploadedEsign(client, {
      filename: 'long-agreement.pdf', pdfBase64: pdf.toString('base64'), title: 'Long Agreement', signers: [{ email: TEST_SIGNER, name: 'Test Signer' }], send: true,
    }));
    const token = new URL(created.link).searchParams.get('token');
    const base = '/api/contracts/' + created.id + '/signing?token=' + token;
    process.env.SKIP_AUTH = 'false';
    const realNow = Date.now;
    try {
      const initialView = data(await invoke('GET', base));
      const fullText = (initialView.agreementBlocks || []).map((block: any) => block.text || '').join(' ');
      assert.match(fullText, /Clause 1 of the long agreement\./);
      assert.match(fullText, /Clause 65 of the long agreement\./);

      // Gmail is down for every attempt of the completion send.
      gmailFailures = 3;
      const mailBefore = sentMail.length;
      const signed = await invoke('POST', '/api/contracts/' + created.id + '/sign', { token, typedName: 'Test Signer', consent: true });
      assert.equal(signed.statusCode, 200, signed.body);
      assert.equal(gmailFailures, 0, 'three attempts');
      assert.equal(sentMail.length, mailBefore);
      assert.equal(data(signed).contract.signers[0].signedCopyEmailState, 'not_sent');
      // The signed PDF download includes all 65 pages plus the certificate page.
      const signedDownload = await invoke('GET', base + '&pdf=1&download=1');
      assert.equal(signedDownload.statusCode, 200);
      assert.equal((await PDFDocument.load(Buffer.from(signedDownload.body, 'base64'))).getPageCount(), 66);

      // An immediate page view does not resend; one after the wait does.
      assert.equal(data(await invoke('GET', base)).contract.signers[0].signedCopyEmailState, 'not_sent');
      assert.equal(sentMail.length, mailBefore);
      gmailFailures = 1;
      Date.now = () => realNow() + 6 * 60 * 1000;
      const view = data(await invoke('GET', base));
      assert.equal(view.contract.signers[0].signedCopyEmailState, 'sent');
      assert.equal(sentMail.length, mailBefore + 1);
      assert.match(Buffer.from(sentMail.at(-1).raw, 'base64url').toString('utf8'), /long-agreement-signed\.pdf/);
      // Once sent, page views never send it again.
      data(await invoke('GET', base));
      assert.equal(sentMail.length, mailBefore + 1);
    } finally {
      Date.now = realNow;
      gmailFailures = 0;
      process.env.SKIP_AUTH = 'true';
    }
    const audit = data(await invoke('GET', '/api/contracts/' + created.id + '/audit'));
    assert.ok(audit.items.some((event: any) => event.action === 'signed_copy_not_sent'));
    assert.ok(audit.items.some((event: any) => event.action === 'signed_copy_sent'));
  });

  it('extracts compact-gap tables with wrapped multi-line cells and Field/Value pairs cleanly', async () => {
    const doc = await PDFDocument.create();
    const regular = doc.embedStandardFont(StandardFonts.Helvetica);
    const bold = doc.embedStandardFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595.28, 841.89]);
    page.drawText('Student Enrollment Agreement', { x: 40, y: 790, font: bold, size: 14 });
    page.drawText('Student Details', { x: 40, y: 760, font: bold, size: 11.5 });
    // Compact ~10pt gap between column 1 ("Student" ends ~74.5) and column 2 (starts at 84), below old 24pt threshold.
    page.drawText('Field', { x: 40, y: 738, font: bold, size: 10 });
    page.drawText('Value', { x: 84, y: 738, font: bold, size: 10 });
    page.drawText('Student', { x: 40, y: 722, font: regular, size: 10 });
    page.drawText('Jordan Example', { x: 84, y: 722, font: regular, size: 10 });
    page.drawText('Option', { x: 40, y: 706, font: regular, size: 10 });
    page.drawText('Option 2: reduced upfront', { x: 84, y: 706, font: regular, size: 10 });

    page.drawText('3. Tuition and Options', { x: 40, y: 670, font: bold, size: 11.5 });
    // 4-column compact table (~12-14pt cell gaps) where columns 3 and 4 wrap onto a continuation line.
    page.drawText('Option', { x: 40, y: 648, font: bold, size: 10 });
    page.drawText('Upfront', { x: 92, y: 648, font: bold, size: 10 });
    page.drawText('Conditional equity', { x: 154, y: 648, font: bold, size: 10 });
    page.drawText('Advisory sessions', { x: 310, y: 648, font: bold, size: 10 });

    page.drawText('Option 1', { x: 40, y: 630, font: regular, size: 10 });
    page.drawText('2,000 USD', { x: 92, y: 630, font: regular, size: 10 });
    page.drawText('None', { x: 154, y: 630, font: regular, size: 10 });
    page.drawText('None', { x: 310, y: 630, font: regular, size: 10 });

    page.drawText('Option 2', { x: 40, y: 612, font: regular, size: 10 });
    page.drawText('1,000 USD', { x: 92, y: 612, font: regular, size: 10 });
    page.drawText('2% equity only if a', { x: 154, y: 612, font: regular, size: 10 });
    page.drawText('Four 60-minute sessions', { x: 310, y: 612, font: regular, size: 10 });
    page.drawText('Qualifying Company forms', { x: 154, y: 598, font: regular, size: 10 });
    page.drawText('over twelve months', { x: 310, y: 598, font: regular, size: 10 });

    const pdf = Buffer.from(await doc.save());
    const created = data(await createUploadedEsign(client, {
      filename: 'compact-table.pdf',
      pdfBase64: pdf.toString('base64'),
      title: 'Student Enrollment Agreement',
      signers: [{ email: TEST_SIGNER, name: 'Jordan Example' }],
      send: true,
    }));
    const token = new URL(created.link).searchParams.get('token');
    const viewed = data(await invoke('GET', '/api/contracts/' + created.id + '/signing?token=' + token));
    const dlBlock = viewed.agreementBlocks.find((b: any) => b.type === 'dl');
    assert.deepEqual(dlBlock, {
      type: 'dl',
      rows: [
        ['Student', 'Jordan Example'],
        ['Option', 'Option 2: reduced upfront'],
      ],
    });
    const tableBlock = viewed.agreementBlocks.find((b: any) => b.type === 'table');
    assert.deepEqual(tableBlock, {
      type: 'table',
      headers: ['Option', 'Upfront', 'Conditional equity', 'Advisory sessions'],
      rows: [
        ['Option 1', '2,000 USD', 'None', 'None'],
        ['Option 2', '1,000 USD', '2% equity only if a Qualifying Company forms', 'Four 60-minute sessions over twelve months'],
      ],
    });
  });
  it('renews an expired emailed link once without disclosing eligibility or accepting an address', async () => {
    const created = data(await createUploadedEsign(client, {
      filename: 'test.pdf', pdfBase64: (await samplePdf()).toString('base64'),
      signers: [{ email: TEST_SIGNER }], send: true,
    }));
    const token = new URL(created.link).searchParams.get('token');
    const base = '/api/contracts/' + created.id;
    const count = sentMail.length;
    const fresh = await invoke('POST', base + '/request-link', { token });
    assert.equal(fresh.statusCode, 202);
    assert.equal(sentMail.length, count);
    const contract = (await getContract(client, created.id))!;
    await updateContract(client, contract, { signers: contract.signers.map((s: any) => ({ ...s, tokenExpiresAt: '2000-01-01T00:00:00Z' })) });
    const results = await Promise.all([1, 2].map(() => invoke('POST', base + '/request-link', { token, email: 'other@example.test' })));
    for (const result of results) assert.equal(result.body, fresh.body);
    assert.equal(sentMail.length, count + 1);
    const message = Buffer.from(sentMail.at(-1).raw, 'base64url').toString();
    assert.ok(message.includes(TEST_SIGNER) && !message.includes('other@example.test'));
    const link = decodeMimeBody(message).match(/https?:[^\s]+\?token=[\w-]+/)![0];
    assert.notEqual(link, created.link);
    assert.equal((await invoke('GET', base + '/signing?token=' + token)).statusCode, 403);
    assert.equal((await invoke('GET', base + '/signing?token=' + new URL(link).searchParams.get('token'))).statusCode, 200);
    for (const id of ['absent', created.id]) {
      const bad = await invoke('POST', '/api/contracts/' + id + '/request-link', { token: 'z'.repeat(43) });
      assert.equal(bad.body, fresh.body);
    }
    assert.equal(sentMail.length, count + 1);
    const now = new Date();
    assert.equal(await reserveRecovery(client, 'source', 'unknown', now), false);
    assert.equal(await reserveRecovery(client, 'source', 'unknown', new Date(now.getTime() + 901000)), true);
  });

  it('requires consent to the current filled student PDF, with tuition from the document', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([595, 842]);
    const regular = pdf.embedStandardFont(StandardFonts.Helvetica);
    const bold = pdf.embedStandardFont(StandardFonts.HelveticaBold);
    let y = 780;
    function line(text: string, heading = false) {
      page.drawText(text, { x: 50, y, font: heading ? bold : regular, size: heading ? 12 : 10 });
      y -= 18;
    }
    line('Course: Sample Course ((https://maven.com/example/course))');
    line('Student Details', true);
    line('Field: Value');
    for (const label of ['Name', 'Address', 'Email', 'Project', 'Option', 'Tuition', 'Deadline', 'Company']) {
      line(label + ': ______________________________');
    }
    line('1. Parties and Scope', true);
    line('Terms of the agreement.');
    line('3.2. The three Options:', true);
    line('Option: Upfront tuition: Equity: Advisory');
    for (const n of [1, 2, 3]) {
      line('Option ' + n + ': US$' + n + '00: None: No');
      line('advisory sessions.');
    }
    line('3.3. Selected Option', true);
    line('Student', true);
    line('Field: Value');
    line('Signature: ______________________________');
    const created = data(await createUploadedEsign(client, {
      filename: 'student.pdf', pdfBase64: Buffer.from(await pdf.save()).toString('base64'),
      signers: [{ email: TEST_SIGNER }], send: true,
    }));
    const token = new URL(created.link).searchParams.get('token');
    const base = '/api/contracts/' + created.id;
    const sign = { token, typedName: 'Test Student', consent: true };
    const signingPath = base + '/signing?token=' + token;
    const before = data(await invoke('GET', signingPath));
    const rendered = JSON.stringify(before.agreementBlocks);
    assert.doesNotMatch(rendered, /Complete above|Field: Value|\(\(https:\/\/maven/);
    assert.doesNotMatch(rendered, /"text":"Student Details"/);
    assert.match(rendered, /https:\/\/maven.com\/example\/course/);
    assert.deepEqual(before.student.choices.map((choice: any) => choice.option), ['Option 1', 'Option 2', 'Option 3']);
    const details = { name: sign.typedName, address: 'Example Street', email: TEST_SIGNER, project: 'Test project',
      option: 'Option 2', tuition: '0', deadline: '2027-01-15', company: 'None' };
    assert.equal((await invoke('POST', base + '/sign', sign)).statusCode, 409);
    assert.equal((await invoke('POST', base + '/student-details', { token, details: { ...details, email: 'bad@example.test' } })).statusCode, 400);
    const result = await invoke('POST', base + '/student-details', { token, details });
    assert.equal(result.statusCode, 200, result.body);
    const doc = (await getContract(client, created.id))!.document;
    assert.equal(doc.review.details.tuition, 'US$200');
    const reviewed = data(await invoke('GET', signingPath));
    assert.deepEqual(reviewed.agreementBlocks.find((block: any) => block.type === 'dl').rows[0], ['Full legal name', sign.typedName]);
    assert.notEqual(doc.sha256, doc.review.sha256);
    assert.equal((await invoke('POST', base + '/sign', { ...sign, reviewHash: doc.sha256 })).statusCode, 409);
    assert.equal((await invoke('POST', base + '/sign', { ...sign, reviewHash: data(result).sha256 })).statusCode, 200);
  });

  it('isolates a single-use phone signature and requires separate final consent', async () => {
    const created = data(await createUploadedEsign(client, {
      filename: 'test.pdf', pdfBase64: (await samplePdf()).toString('base64'),
      signers: [{ email: TEST_SIGNER }], send: true,
    }));
    const token = new URL(created.link).searchParams.get('token');
    const base = '/api/contracts/' + created.id;
    const issued = await invoke('POST', base + '/phone-link', { token, emailLink: true });
    assert.equal(issued.statusCode, 200, issued.body);
    assert.match(data(issued).qr, /^data:image\/png;base64,/);
    const raw = Buffer.from(sentMail.at(-1).raw, 'base64url').toString();
    const phone = decodeMimeBody(raw).match(/#signature=([\w-]+)/)![1];
    assert.notEqual(phone, token);
    assert.equal((await invoke('GET', base + '/signing?token=' + phone)).statusCode, 403);
    assert.equal((await invoke('POST', base + '/sign', { token: phone, typedName: 'Test', consent: true })).statusCode, 403);
    assert.equal((await invoke('POST', base + '/phone-upload', { token: phone, ink: [[[900, 0]]] })).statusCode, 400);
    const ink = [[[0, 0], [100, 120], [150, 70]]];
    assert.equal((await invoke('POST', base + '/phone-upload', { token: phone, ink })).statusCode, 200);
    assert.equal((await invoke('POST', base + '/phone-upload', { token: phone, ink })).statusCode, 403);
    const state = data(await invoke('POST', base + '/phone-status', { token }));
    assert.deepEqual(state.ink, ink);
    assert.equal((await getContract(client, created.id))!.status, 'sent');
    const signature = { token, usePhone: true, typedName: 'Test Signer', inkHash: state.inkHash };
    assert.equal((await invoke('POST', base + '/sign', signature)).statusCode, 400);
    assert.equal((await invoke('POST', base + '/sign', { ...signature, consent: true, inkHash: 'old' })).statusCode, 409);
    const signed = await invoke('POST', base + '/sign', { ...signature, consent: true });
    assert.equal(signed.statusCode, 200, signed.body);
    assert.equal(data(signed).contract.status, 'signed');
    assert.deepEqual((await getContract(client, created.id))!.signers[0].ink, ink);
  });


  it('fills recipient details, rejects a stale review, and stamps the final PDF', async () => {
    const pdf = await PDFDocument.load(await samplePdf());
    const fields = pdf.getForm();
    const [page] = pdf.getPages();
    for (const [index, key] of ['name', 'address', 'signature', 'date'].entries()) {
      fields.createTextField('signer_' + key).addToPage(page, { x: 50, y: 600 - 40 * index, width: 410, height: 24 });
    }
    const created = await createUploadedEsign(client, {
      filename: 'recipient-fields.pdf', pdfBase64: Buffer.from(await pdf.save()).toString('base64'),
      signers: [{ name: 'Test Recipient', email: TEST_SIGNER }], linkOnly: true,
    });
    assert.equal(created.statusCode, 201, created.body);
    const request = data(created);
    const token = new URL(request.link).searchParams.get('token');
    const base = '/api/contracts/' + request.id;
    const view = await invoke('GET', base + '/signing?token=' + token);
    assert.deepEqual(data(view).recipientDetails.details, { name: '', address: '' });
    const details = { name: 'Test Recipient', address: '24 Example Lane, Berlin' };
    const saved = await invoke('POST', base + '/recipient-details', { token, details });
    assert.equal(saved.statusCode, 200, saved.body);
    const reviewHash = data(saved).sha256;
    const reviewed = await invoke('GET', base + '/signing?pdf=1&token=' + token);
    assert.equal(sha256Hex(Buffer.from(reviewed.body, 'base64')), reviewHash);
    const signature = { token, typedName: details.name, consent: true };
    assert.equal((await invoke('POST', base + '/sign', { ...signature, reviewHash: 'old' })).statusCode, 409);
    assert.equal((await invoke('POST', base + '/sign', { ...signature, reviewHash, typedName: 'Different Person' })).statusCode, 400);
    const signed = await invoke('POST', base + '/sign', { ...signature, reviewHash });
    assert.equal(signed.statusCode, 200, signed.body);
    const final = await invoke('GET', base + '/signing?pdf=1&token=' + token);
    assert.equal(final.statusCode, 200);
    const finalPdf = await PDFDocument.load(Buffer.from(final.body, 'base64'));
    assert.equal(finalPdf.getPageCount(), 2);
    assert.equal(finalPdf.getForm().getFields().length, 0);
  });


  for (const useSaved of [false, true]) {
    it('approves with ' + (useSaved ? 'a saved' : 'a one-time') + ' signature after the recipient signs', async () => {
      const pdf = await PDFDocument.load(await samplePdf());
      const form = pdf.getForm();
      const [page] = pdf.getPages();
      const keys = ['signer_name', 'signer_address', 'signer_signature', 'signer_date', 'owner_signature', 'owner_date'];
      for (const [index, key] of keys.entries()) {
        form.createTextField(key).addToPage(page, { x: 50, y: 600 - 40 * index, width: 410, height: 24 });
      }
      const created = await createUploadedEsign(client, {
        filename: 'owner-approval.pdf', pdfBase64: Buffer.from(await pdf.save()).toString('base64'),
        signers: [{ name: 'Test Recipient', email: TEST_SIGNER }, { name: 'Test Client', email: 'staff@example.test' }],
        ownerSigns: true, send: true,
      });
      assert.equal(created.statusCode, 201, created.body);
      const request = data(created);
      assert.deepEqual(request.contract.document.alreadySignedBy, []);
      assert.doesNotMatch(JSON.stringify(sentMail.slice(-2)), /already signed by/i);
      const recipientToken = new URL(request.links[0].link).searchParams.get('token');
      assert.equal(request.links[1].link, null);
      assert.equal(request.links[1].waitingForTurn, true);
      assert.equal(request.contract.signers[1].emailDeliveryState, undefined);
      const noticeRaw = Buffer.from(sentMail.at(-1).raw, 'base64url').toString();
      const notice = decodeMimeBody(noticeRaw);
      assert.match(notice, /We sent "owner approval" to Test Recipient/i);
      assert.doesNotMatch(notice, /[?&]token=/i);
      const base = '/api/contracts/' + request.id;
      const details = { name: 'Test Recipient', address: '24 Example Lane, Berlin' };
      const saved = await invoke('POST', base + '/recipient-details', { token: recipientToken, details });
      assert.equal(saved.statusCode, 200, saved.body);
      const reviewHash = data(saved).sha256;
      const recipientConsent = { token: recipientToken, typedName: details.name, consent: true, reviewHash };
      const withoutInk = await invoke('POST', base + '/sign', recipientConsent);
      assert.equal(withoutInk.statusCode, 400, withoutInk.body);
      assert.equal(data(withoutInk).code, 'drawn_signature_required');
      const invalidInk = await invoke('POST', base + '/sign', { ...recipientConsent, drawnInk: [[[20, 40]]] });
      assert.equal(invalidInk.statusCode, 400);
      const issued = await invoke('POST', base + '/phone-link', { token: recipientToken, emailLink: true, reviewHash });
      assert.equal(issued.statusCode, 200, issued.body);
      assert.match(data(issued).qr, /^data:image\/png;base64,/);
      const raw = Buffer.from(sentMail.at(-1).raw, 'base64url').toString();
      const phone = decodeMimeBody(raw).match(/#signature=([\w-]+)/)![1];
      const recipientInk = [[[18, 60], [42, 4], [85, 68], [120, 25]]];
      assert.equal((await invoke('POST', base + '/phone-upload', { token: phone, ink: recipientInk })).statusCode, 200);
      const { inkHash } = data(await invoke('POST', base + '/phone-status', { token: recipientToken }));
      assert.equal((await invoke('POST', base + '/sign', { ...recipientConsent, usePhone: true, inkHash: 'old' })).statusCode, 409);
      const recipient = await invoke('POST', base + '/sign', { ...recipientConsent, usePhone: true, inkHash });
      assert.equal(recipient.statusCode, 200, recipient.body);
      assert.deepEqual((await getContract(client, request.id))?.signers[0].ink, recipientInk);
      assert.equal(data(recipient).awaitingRole, 'external-2');

      const readyRaw = Buffer.from(sentMail.at(-1).raw, 'base64url').toString();
      const ready = decodeMimeBody(readyRaw);
      assert.match(ready, /Test Recipient signed/);
      const ownerToken = ready.match(/[?&]token=([\w-]+)/)?.[1];
      assert.ok(ownerToken);
      assert.equal((await getContract(client, request.id))?.signers[1].emailDeliveryState, 'sent');
      const approval = { token: ownerToken, typedName: 'Test Client', consent: true, reviewHash };
      assert.equal((await invoke('POST', base + '/sign', approval)).statusCode, 403);
      assert.equal((await invoke('POST', base + '/approve', approval)).statusCode, 401);
      const previous = process.env.E2E_TEMPLATE_ACTOR_ID;
      process.env.E2E_TEMPLATE_ACTOR_ID = USER_ID;
      try {
        const signaturePath = '/api/contracts/signature-profile';
        const ink = [[[18, 60], [42, 4], [85, 68], [120, 25]]];
        assert.equal(data(await invoke('GET', signaturePath)).signature, null);
        const withoutInk = await invoke('POST', base + '/approve', approval);
        assert.equal(data(withoutInk).code, 'drawn_signature_required');
        assert.equal((await invoke('POST', base + '/approve', { ...approval, drawnInk: [[[20, 40]]] })).statusCode, 400);
        let signature: { signatureRevision: string } | { drawnInk: typeof ink } = { drawnInk: ink };
        if (useSaved) {
          const profile = await invoke('PUT', signaturePath, { ink });
          assert.equal(profile.statusCode, 200, profile.body);
          const signatureRevision = data(profile).revision;
          assert.equal(data(await invoke('GET', signaturePath)).signature.revision, signatureRevision);
          assert.equal((await invoke('POST', base + '/approve', { ...approval, signatureRevision: 'stale' })).statusCode, 409);
          signature = { signatureRevision };
        }
        const signed = await invoke('POST', base + '/approve', { ...approval, ...signature });
        assert.deepEqual((await getContract(client, request.id))?.signers[1].ink, ink);
        if (!useSaved) assert.equal(data(await invoke('GET', signaturePath)).signature, null);
        assert.equal(signed.statusCode, 200, signed.body);
        assert.equal(data(signed).contract.status, 'signed');
        const final = await invoke('GET', base + '/signing?pdf=1&token=' + ownerToken);
        assert.equal(final.statusCode, 200);
        const finalPdf = await PDFDocument.load(Buffer.from(final.body, 'base64'));
        assert.equal(finalPdf.getForm().getFields().length, 0);
        assert.equal((await invoke('DELETE', signaturePath)).statusCode, 200);
        assert.equal(data(await invoke('GET', signaturePath)).signature, null);
      } finally {
        if (previous === undefined) delete process.env.E2E_TEMPLATE_ACTOR_ID;
        else process.env.E2E_TEMPLATE_ACTOR_ID = previous;
      }
    });
  }

  it('creates an independent editable copy and signs its YAML-defined agreement in order', async () => {
    const endpoint = '/api/contracts/templates/student-agreement-test';
    const yamlText = [
      'title: Test Student Agreement',
      'parties:',
      '  countersigner: {name: Esign Tester, email: staff@example.test}',
      'elements:',
      '  - {id: address, filled_by: signer}',
      '  - {id: project, filled_by: signer}',
      '  - {id: deadline, type: date, filled_by: sender}',
      '  - {id: company, filled_by: signer}',
      '  - id: option',
      '    type: dropdown',
      '    filled_by: signer',
      '    items:',
      '      - {value: Option 1, data: {tuition: US$15}}',
      '      - {value: Option 2, data: {tuition: US$10}}',
      '      - {value: Option 3, data: {tuition: US$5}}',
      'sections:',
      '  - heading: Student Details',
      '    body: |-',
      '      Full legal name: {{name}}',
      '      Full address: {{address}}',
      '      Email: {{email}}',
      '      Course project: {{project}}',
      '      Selected Option: {{option}}',
      '      Payment deadline: {{deadline}}',
      '      Existing company: {{company}}',
      '  - heading: 1. Scope',
      '    body: Test agreement.',
      '  - heading: 12. Signatures',
      '    body:',
      '      - Student',
      '      - {p: "Full legal name: {{name}}", tight: true}',
      '      - {p: "Selected Option: {{option}}", tight: true}',
      '      - {p: "Date: {{date.signer}}", tight: true}',
      '      - {p: "Signature: {{signature.signer}}", tight: true}',
      '      - Instructor',
      '      - {p: "Date: {{date.countersigner}}", tight: true}',
      '      - {p: "Signature: {{signature.countersigner}}", tight: true}',
    ].join('\n');
    const template = { yaml: yamlText };
    // Shape is never validated: a bare definition is accepted, not-YAML is not.
    const bareEndpoint = endpoint + '-bare';
    assert.equal((await invoke('PUT', bareEndpoint, { yaml: 'title: Bare' })).statusCode, 201);
    assert.equal((await invoke('DELETE', bareEndpoint)).statusCode, 200);
    assert.equal((await invoke('PUT', bareEndpoint, { yaml: 'title: [unclosed' })).statusCode, 400);
    assert.equal((await invoke('PUT', bareEndpoint, { text: 'Markdown is no longer accepted' })).statusCode, 400);
    const created = await invoke('PUT', endpoint, template);
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(data(created).state, 'ready');
    assert.equal((await invoke('PUT', endpoint, template)).statusCode, 409);
    const count = sentMail.length;
    const copy = await invoke('POST', endpoint + '/copy');
    assert.equal(copy.statusCode, 201, copy.body);
    assert.equal(data(copy).status, 'draft');
    const base = '/api/contracts/' + data(copy).id;
    assert.equal((await invoke('POST', base + '/send')).statusCode, 409);
    const prefill = {
      name: 'Éva Test', address: '', email: TEST_SIGNER, project: 'Demo project',
      option: 'Option 2', deadline: '2027-01-05', company: 'none',
    };
    // Values are never checked, only filled in.
    assert.equal((await invoke('PATCH', base + '/draft', { option: 'Option 9', deadline: 'soon' })).statusCode, 200);
    // The address may be left empty at issue time; the student completes it.
    const filled = await invoke('PATCH', base + '/draft', prefill);
    assert.equal(filled.statusCode, 200, filled.body);
    assert.equal(data(filled).studentDetails['option.tuition'], 'US$10');
    assert.equal(data(filled).studentDetails.address, '');
    assert.equal((await invoke('GET', base + '/pdf?which=draft')).statusCode, 200);
    const edited = await invoke('PATCH', base + '/draft', { ...prefill, project: 'Updated project' });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.deepEqual(data(await invoke('POST', endpoint + '/copy')).signers, []);
    assert.equal(data(await invoke('GET', endpoint)).yaml, yamlText);
    assert.equal(sentMail.length, count);

    const sent = await invoke('POST', base + '/send');
    assert.equal(sent.statusCode, 200, sent.body);
    const { contract, signingUrls } = data(sent);
    assert.equal(contract.status, 'sent');
    const stored = await getContract(client, contract.id);
    assert.equal(stored?.document.markdown, true);
    assert.equal(stored?.document.source, undefined);
    assert.equal(stored?.document.definition, yamlText);
    assert.deepEqual(Object.keys(signingUrls), ['external']);
    assert.equal(sentMail.length, count + 2, 'student invitation and countersigner status notice');
    assert.equal((await invoke('PATCH', base + '/draft', prefill)).statusCode, 409);
    const token = new URL(signingUrls.external).searchParams.get('token');
    const page = await invoke('GET', base + '/signing?token=' + token);
    assert.equal(page.statusCode, 200, page.body);
    const review = data(page);
    assert.equal(review.pendingRole, 'external');
    assert.equal(review.student, undefined);
    assert.equal(review.recipientDetails, undefined);
    // The fields ride inside the agreement blocks, at their marker positions.
    assert.deepEqual(review.markdown.elements.find((element: any) => element.id === 'option').items.map((item: any) => item.data.tuition), ['US$15', 'US$10', 'US$5']);
    assert.equal(review.markdown.elements.find((element: any) => element.id === 'deadline').filledBy, 'sender');
    assert.equal(review.markdown.details.project, 'Updated project');
    assert.equal(review.markdown.details.address, '');
    const segmentBlock = review.agreementBlocks.find((block: any) => Array.isArray(block.segments)
      && block.segments.some((segment: any) => segment.element === 'address'));
    assert.ok(segmentBlock, 'a block carries the address field inline');
    assert.ok(segmentBlock.segments.some((segment: any) => segment.text?.includes('Full address')));
    const prefillPdf = Buffer.from((await invoke('GET', base + '/signing?pdf=1&token=' + token)).body, 'base64');
    assert.match(JSON.stringify(await extractPdfAgreementBlocks(prefillPdf)), /Updated project/);

    const ink = [[[18, 60], [42, 4], [85, 68], [120, 25]]];
    // Signing before the details are submitted is refused.
    assert.equal((await invoke('POST', base + '/sign', { token, typedName: prefill.name, consent: true, drawnInk: ink })).statusCode, 409);
    const submitted = {
      name: 'Éva Testova', address: 'Example Straße 1, Berlin', email: TEST_SIGNER, project: 'Final project',
      option: 'Option 2', deadline: '2027-01-05', company: 'none',
    };
    // Signing needs an email the invitation was sent to: a different one is ignored, the invited one is used.
    assert.equal((await invoke('POST', base + '/markdown-details', { token, details: { ...submitted, address: '' } })).statusCode, 200);
    // The student cannot move the payment deadline: a submitted deadline is
    // ignored, and the stored details keep the issue-time deadline.
    const tampered = await invoke('POST', base + '/markdown-details', { token, details: { ...submitted, deadline: '2027-03-01' } });
    assert.equal(tampered.statusCode, 200, tampered.body);
    const afterTamper = data(await invoke('GET', base + '/signing?token=' + token));
    assert.equal(afterTamper.markdown.details.deadline, '2027-01-05');
    const savedDetails = await invoke('POST', base + '/markdown-details', { token, details: submitted });
    assert.equal(savedDetails.statusCode, 200, savedDetails.body);
    const reviewHash = data(savedDetails).sha256;
    const filledPdf = Buffer.from((await invoke('GET', base + '/signing?pdf=1&token=' + token)).body, 'base64');
    const filledText = JSON.stringify(await extractPdfAgreementBlocks(filledPdf));
    assert.match(filledText, /Éva Testova/);
    assert.match(filledText, /Final project/);
    assert.match(filledText, /Option 2/);
    assert.match(filledText, /2027-01-05/);
    assert.doesNotMatch(filledText, /2027-03-01/);
    // The signature binds to the reviewed document, never to a stale one.
    assert.equal((await invoke('POST', base + '/sign', { token, typedName: submitted.name, consent: true, reviewHash: 'stale', drawnInk: ink })).statusCode, 409);
    const accepted = await invoke('POST', base + '/sign', { token, typedName: submitted.name, consent: true, reviewHash, drawnInk: ink });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(data(accepted).awaitingRole, 'external-2');
    assert.equal(sentMail.length, count + 3);
    const ownerMail = decodeMimeBody(Buffer.from(sentMail.at(-1).raw, 'base64url').toString());
    const ownerToken = ownerMail.match(/[?&]token=([\w-]+)/)?.[1];
    assert.ok(ownerToken);
    const before = process.env.E2E_TEMPLATE_ACTOR_ID;
    process.env.E2E_TEMPLATE_ACTOR_ID = USER_ID;
    try {
      const completed = await invoke('POST', base + '/approve', { token: ownerToken, typedName: 'Esign Tester', consent: true, reviewHash, drawnInk: ink });
      assert.equal(completed.statusCode, 200, completed.body);
      assert.equal(data(completed).contract.status, 'signed');
      assert.equal(data(await invoke('POST', base + '/verify')).intact, true);
      const signedPdf = Buffer.from((await invoke('GET', base + '/signing?pdf=1&token=' + ownerToken)).body, 'base64');
      const signedText = JSON.stringify(await extractPdfAgreementBlocks(signedPdf));
      assert.match(signedText, /Éva Testova/);
      assert.match(signedText, /Example Straße 1, Berlin/);
      assert.match(signedText, /Final project/);
      assert.match(signedText, /Option 2/);
      assert.match(signedText, /2027-01-05/);
    } finally {
      if (before === undefined) delete process.env.E2E_TEMPLATE_ACTOR_ID;
      else process.env.E2E_TEMPLATE_ACTOR_ID = before;
    }
    // A retired template can be deleted; copies already made are unaffected.
    assert.equal((await invoke('DELETE', endpoint)).statusCode, 200);
    assert.equal((await invoke('GET', endpoint)).statusCode, 404);
  });

  it('issues and signs a bilingual two-column agreement with no options and a signer-completed tax number', async () => {
    const endpoint = '/api/contracts/templates/bilingual-agreement-test';
    const yamlText = [
      'title: Test Honorarvertrag / Test Freelance Agreement',
      'languages: [de, en]',
      'layout: columns',
      'parties:',
      '  countersigner: {name: Esign Tester, email: staff@example.test, label: {de: Auftraggeber, en: Client}}',
      '  signer:',
      '    label: {de: Auftragnehmer, en: Contractor}',
      '    name: {element: name}',
      '    email: {element: email}',
      '    address: {filled_by: signer, label: {de: Anschrift, en: Address}}',
      '    tax_id: {filled_by: signer, label: {de: Steuernummer, en: Tax number}}',
      'sections:',
      '  - heading: {de: "§ 1 Vertragsparteien", en: "§ 1 Parties"}',
      '    body: {de: "{{parties}}", en: "{{parties}}"}',
      '  - heading: {de: "§ 4 Vergütung", en: "§ 4 Fee"}',
      '    body: {de: 75 EUR pro Zeitstunde., en: EUR 75 per clock hour.}',
      'signatures: [countersigner, signer]',
    ].join('\n');
    const template = { yaml: yamlText };
    const created = await invoke('PUT', endpoint, template);
    assert.equal(created.statusCode, 201, created.body);
        const preview = await invoke('POST', endpoint + '/preview', {});
    assert.equal(preview.statusCode, 200, preview.body);
    const copy = await invoke('POST', endpoint + '/copy');
    assert.equal(copy.statusCode, 201, copy.body);
    const base = '/api/contracts/' + data(copy).id;
    const filled = await invoke('PATCH', base + '/draft', { name: 'Robin Test', email: TEST_SIGNER });
    assert.equal(filled.statusCode, 200, filled.body);
    assert.deepEqual(data(filled).studentDetails, { name: 'Robin Test', email: TEST_SIGNER, 'signer.address': '', 'signer.tax_id': '' });
    const sent = await invoke('POST', base + '/send');
    assert.equal(sent.statusCode, 200, sent.body);
    const token = new URL(data(sent).signingUrls.external).searchParams.get('token');
    const page = data(await invoke('GET', base + '/signing?token=' + token));
    assert.equal(page.markdown.elements.some((element: any) => element.type === 'dropdown'), false);
    assert.equal(page.agreementBlocks.filter((block: any) => block.type === 'row').length, 3);
    const ink = [[[18, 60], [42, 4], [85, 68], [120, 25]]];
    const submitted = { name: 'Robin Test', email: TEST_SIGNER, 'signer.address': 'Musterweg 1, Berlin', 'signer.tax_id': '12/345/67890' };
    const without = await invoke('POST', base + '/markdown-details', { token, details: { ...submitted, 'signer.tax_id': '' } });
    assert.equal(without.statusCode, 200, without.body);
    const saved = await invoke('POST', base + '/markdown-details', { token, details: submitted });
    assert.equal(saved.statusCode, 200, saved.body);
    const reviewHash = data(saved).sha256;
    assert.notEqual(reviewHash, data(without).sha256, 'the tax number is bound into the document hash');
    const accepted = await invoke('POST', base + '/sign', { token, typedName: submitted.name, consent: true, reviewHash, drawnInk: ink });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const ownerMail = decodeMimeBody(Buffer.from(sentMail.at(-1).raw, 'base64url').toString());
    const ownerToken = ownerMail.match(/[?&]token=([\w-]+)/)?.[1];
    assert.ok(ownerToken);
    const before = process.env.E2E_TEMPLATE_ACTOR_ID;
    process.env.E2E_TEMPLATE_ACTOR_ID = USER_ID;
    try {
      const completed = await invoke('POST', base + '/approve', { token: ownerToken, typedName: 'Esign Tester', consent: true, reviewHash, drawnInk: ink });
      assert.equal(completed.statusCode, 200, completed.body);
      const signedPdf = Buffer.from((await invoke('GET', base + '/signing?pdf=1&token=' + ownerToken)).body, 'base64');
      const signedText = JSON.stringify(await extractPdfAgreementBlocks(signedPdf));
      // The tax number rides in the final PDF, in both columns.
      assert.equal(signedText.match(/12\/345\/67890/g)?.length, 2, signedText);
      assert.match(signedText, /Musterweg/);
    } finally {
      if (before === undefined) delete process.env.E2E_TEMPLATE_ACTOR_ID;
      else process.env.E2E_TEMPLATE_ACTOR_ID = before;
    }
    assert.equal((await invoke('DELETE', endpoint)).statusCode, 200);
  });

  it('issues a one-off contract straight from a definition, with no template', async () => {
    const yamlText = [
      'title: One-off Freelance Agreement',
      'parties:',
      '  countersigner: {name: Esign Tester, email: staff@example.test}',
      '  signer: {name: {element: name}, tax_id: {filled_by: signer}}',
      'sections:',
      '  - heading: Services',
      '    body: "Contractor {{name}}, tax number {{signer.tax_id}}."',
      'signatures: [signer, countersigner]',
    ].join('\n');
    assert.equal((await invoke('POST', '/api/contracts/issue', { yaml: 'title: [unclosed', name: 'A', email: TEST_SIGNER })).statusCode, 400);
    const issued = await invoke('POST', '/api/contracts/issue', { yaml: yamlText, name: 'Vee Example', email: TEST_SIGNER });
    assert.equal(issued.statusCode, 200, issued.body);
    const base = '/api/contracts/' + data(issued).id;
    assert.equal(data(issued).status, 'draft');
    assert.equal(data(issued).templateId, undefined);
    assert.equal((await invoke('GET', base + '/pdf?which=draft')).statusCode, 200);
    const sent = await invoke('POST', base + '/send', { linkOnly: true });
    assert.equal(sent.statusCode, 200, sent.body);
    const stored = await getContract(client, data(issued).id);
    assert.equal(stored?.document.definition, yamlText);
    assert.equal(stored?.linkOnly, true);
    const token = new URL(data(sent).signingUrls.external).searchParams.get('token');
    const page = data(await invoke('GET', base + '/signing?token=' + token));
    assert.equal(page.markdown.details.name, 'Vee Example');
    assert.ok(page.agreementBlocks.length > 0);
  });

  it('signs a contract that declares no countersigner with its one signer', async () => {
    const yamlText = ['title: Declaration', 'sections:', '  - body: "I, {{name}}, agree."', 'signatures: [signer]'].join('\n');
    const issued = await invoke('POST', '/api/contracts/issue', { yaml: yamlText, name: 'Solo Signer', email: TEST_SIGNER });
    assert.equal(issued.statusCode, 200, issued.body);
    assert.equal(data(issued).signers.length, 1);
    const base = '/api/contracts/' + data(issued).id;
    const sent = data(await invoke('POST', base + '/send', { linkOnly: true }));
    const token = new URL(sent.signingUrls.external).searchParams.get('token');
    const saved = data(await invoke('POST', base + '/markdown-details', { token, details: { name: 'Solo Signer' } }));
    const signed = await invoke('POST', base + '/sign', { token, typedName: 'Solo Signer', consent: true, reviewHash: saved.sha256 });
    assert.equal(signed.statusCode, 200, signed.body);
    assert.equal(data(signed).contract.status, 'signed');
    const pdf = Buffer.from((await invoke('GET', base + '/pdf')).body, 'base64');
    assert.match(JSON.stringify(await extractPdfAgreementBlocks(pdf)), /\/s\/ Solo Signer/);
  });
});
