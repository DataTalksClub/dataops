const { test, expect } = require('@playwright/test');
const { PDFDocument, StandardFonts } = require('pdf-lib');

// The Documents area's two records: a library document and a signing request.
// Each opens in a dialog over its list and has an address that reopens it.

async function syntheticPdf(title) {
  const pdf = await PDFDocument.create();
  const font = pdf.embedStandardFont(StandardFonts.Helvetica);
  pdf.addPage([595.28, 841.89]).drawText(title, { x: 50, y: 780, font, size: 14 });
  return Buffer.from(await pdf.save());
}

const RECORD = 'dialog.documents-record-dialog[open]';

test('a library document opens from the list, keeps its address and archives only after a confirmation', async ({ page, request }) => {
  const tag = Date.now().toString(36);
  const title = `Synthetic certificate ${tag}`;
  const uploaded = await request.post('/api/document-library', {
    multipart: {
      file: { name: `certificate-${tag}.pdf`, mimeType: 'application/pdf', buffer: await syntheticPdf(title) },
      title, dossier: `e2e-${tag}`, docType: 'certificate', lifecycle: 'long-lived',
    },
  });
  expect(uploaded.status()).toBe(201);
  const { document: filed } = await uploaded.json();

  await page.goto(`/documents?dossier=e2e-${tag}`);
  const name = page.getByRole('link', { name: title });
  await expect(name).toHaveAttribute('href', `/documents?document=${filed.id}`);
  await name.click();
  const record = page.locator(RECORD);
  await expect(record.getByRole('heading', { name: title })).toBeVisible();
  // The address names the record and keeps the list's filter.
  await expect(page).toHaveURL(new RegExp(`/documents\\?dossier=e2e-${tag}&document=${filed.id}$`));
  await expect(record.locator('.dk-record__context')).toHaveText(`Certificate · E2e-${tag} dossier`);
  await expect(record.locator('.dk-badge')).toHaveText(['Filed']);
  await expect(record.locator('.dk-button--primary')).toHaveText(['Download']);
  await expect(record.locator('.dk-button--danger')).toHaveCount(0);

  // Closing returns to the list's address; Back does not reopen the dialog.
  await page.keyboard.press('Escape');
  await expect(record).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/documents\\?dossier=e2e-${tag}$`));
  await expect(name).toBeFocused();

  // So does any other cell of its row.
  await page.locator('tr', { has: name }).locator('td').first().click();
  await expect(record.getByRole('heading', { name: title })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(record).toHaveCount(0);

  // The address alone reopens it, after a reload too.
  await page.goto(`/documents?document=${filed.id}`);
  await expect(record.getByRole('heading', { name: title })).toBeVisible();

  // Archive is in the More menu and asks first; the confirming button is the danger one.
  await record.getByRole('button', { name: 'More actions' }).click();
  await record.getByRole('menuitem', { name: 'Archive…' }).click();
  const confirm = page.locator('dialog[data-documents-confirm="archive"]');
  await expect(confirm.locator('.dk-button--primary')).toHaveCount(0);
  await confirm.locator('.dk-button--danger', { hasText: 'Archive' }).click();
  await expect(record.locator('.dk-badge')).toHaveText(['Archived']);
  await expect(page.getByRole('link', { name: title })).toHaveCount(0);
  // An archived document is still reachable by its address, where Restore is the step.
  await page.reload();
  await expect(record.locator('.dk-button--primary')).toHaveText(['Restore']);
  await record.getByRole('button', { name: 'Restore' }).click();
  await expect(record.locator('.dk-badge')).toHaveText(['Filed']);
  await expect(page.getByRole('link', { name: title })).toHaveCount(1);
});

test('a signing request opens by its address with the signer it waits for and its parent as a link', async ({ page, request }) => {
  const tag = Date.now().toString(36);
  const organization = await (await request.post('/api/sponsor-crm/organizations', { data: { displayName: `Synthetic Org ${tag}` } })).json();
  const title = `Synthetic agreement ${tag}`;
  // Issued from a Markdown template: the uploaded-PDF creation flow is gone.
  const templateId = `e2e-signing-${tag}`;
  const template = await request.put(`/api/contracts/templates/${templateId}`, { data: { yaml: [
    `title: ${title}`,
    'parties:',
    '  countersigner: {name: Alexey Grigorev (DataTalks.Club), email: alexey@datatalks.club}',
    'elements:',
    '  - id: option',
    '    type: dropdown',
    '    filled_by: signer',
    '    items:',
    '      - {value: Option 1, data: {tuition: "US$1,599"}}',
    '      - {value: Option 2, data: {tuition: "US$799"}}',
    'sections:',
    '  - heading: Student Details',
    '    body: |-',
    '      Student: {{name}}',
    '      Selected Option: {{option}}',
    '      Signed: {{signature.signer}} Date: {{date.signer}}',
    '      Countersigned: {{signature.countersigner}} Date: {{date.countersigner}}',
  ].join('\n') } });
  expect(template.status()).toBe(201);
  const copy = await request.post(`/api/contracts/templates/${templateId}/copy`, { data: { recordId: organization.id } });
  expect(copy.status()).toBe(201);
  const { id } = await copy.json();
  const filled = await request.patch(`/api/contracts/${id}/draft`, { data: {
    name: 'Jonas Example', email: `jonas-${tag}@example.test`, option: 'Option 1',
  } });
  expect(filled.status()).toBe(200);
  const sent = await request.post(`/api/contracts/${id}/send`, { data: { linkOnly: true } });
  expect(sent.status()).toBe(200);

  const reads = [];
  page.on('request', (sent) => { if (sent.url().endsWith(`/api/contracts/${id}`)) reads.push(sent.url()); });
  await page.goto(`/documents/signing?request=${id}`);
  const record = page.locator(RECORD);
  await expect(record.getByRole('heading', { name: title })).toBeVisible();
  expect(reads).toHaveLength(1);
  await expect(record.locator('.dk-record__context')).toHaveText(`Signing request · Synthetic Org ${tag}`);
  await expect(record.locator('.dk-record__context a')).toHaveAttribute('href', `/sponsors/companies/${organization.id}`);
  await expect(record.locator('.dk-badge')).toHaveText(['Awaiting signature']);
  await expect(record.locator('.dk-next__text')).toHaveText('Waiting for Jonas Example to sign');
  await expect(record.locator('.dk-button--primary')).toHaveText(['Create new link']);
  await expect(record.locator('.documents-signers__row')).toHaveCount(2);
  // History is closed and loads when opened.
  const history = record.locator('details.dk-disclosure');
  await expect(history).not.toHaveAttribute('open', '');
  await history.locator('summary').click();
  await expect(history.locator('.documents-history__row').first()).toContainText('Request created');
  // The new links are handed over with a Copy control per signer, never printed.
  await record.getByRole('button', { name: 'Create new link' }).click();
  const notice = record.locator('[data-record-notice="success"]');
  await expect(notice.getByRole('button', { name: "Copy Jonas Example’s link" })).toBeVisible();
  await expect(notice).not.toContainText('token=');

  // The list names the same request as a link to this address.
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/documents\/signing$/);
  await expect(page.getByRole('link', { name: title })).toHaveAttribute('href', `/documents/signing?request=${id}`);

  // An address that names no request says so and offers the way back.
  await page.goto('/documents/signing?request=00000000-0000-4000-8000-000000000000');
  await expect(record.locator('[data-record-state="not-found"]')).toContainText('This signing request does not exist');
  await record.getByRole('button', { name: 'Back to Signing' }).click();
  await expect(record).toHaveCount(0);
  await expect(page).toHaveURL(/\/documents\/signing$/);
});
