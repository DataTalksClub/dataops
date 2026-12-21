import { decodeMimeBody } from './helpers/raw-mime';
import { buildHold } from '../src/calendar/holds';
import { putCalendarHold } from '../src/db/calendarHolds';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS } from '../src/db/tableNames';
import { sponsorDocKey } from '../src/db/sponsorDocs';

import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createCard, updateCard } from '../src/db/cards';
import { createTask, getTask } from '../src/db/tasks';
import { createPodcastEpisode } from '../src/db/podcastEpisodes';
import { createUser } from '../src/db/users';
import { humanBearer } from './helpers/human-bearer';
import { getSponsorDoc, setSponsorDocEmailDelivery, updateSponsorDoc } from '../src/db/sponsorDocs';
import { isAnonymousSponsorDocAsset, resolveSponsorEmailOwningTaskId } from '../src/routes/sponsorDocs';
import { setSponsorDocEmailDepsForTests } from '../src/sponsorDocs/emailDelivery';
import {
  NEWSLETTER_SPONSOR_EMAIL_TEMPLATE_ID,
  renderNewsletterSponsorEmail,
  setKnowledgeEmailTemplateLoaderForTests,
} from '../src/sponsorDocs/knowledgeEmailTemplate';
import { templateLink } from './helpers/cardTemplate';

const EMAIL_TEMPLATE_FIXTURE = [
  '---',
  `id: ${NEWSLETTER_SPONSOR_EMAIL_TEMPLATE_ID}`,
  'doc_type: template',
  '---',
  'Use the appropriate subject title for the type of Newsletter:',
  '',
  '1. Main Slot',
  '',
  '<COMPANY> + DataTalks.Club Newsletter - MM-DD-YYYY',
  '',
  '2. Secondary Slot',
  '',
  '<COMPANY> + DataTalks.Club Newsletter (Secondary Slot) - MM-DD-YYYY',
  '',
  '3. Stand-alone Newsletter',
  '',
  '<COMPANY> + DataTalks.Club Newsletter (Stand-alone) - MM-DD-YYYY',
  '',
  '### Template 2: Initial Introduction to Sponsor (Scheduled Newsletter Date)',
  '',
  '```text',
  'Hello <RECIPIENT_NAME>,',
  '',
  'Your <COMPANY_NAME> placement is on <NEWSLETTER_DATE>.',
  'Document: <COPY_DOCUMENT_URL>',
  'Code: <ACCESS_CODE>',
  '',
  'Past issue examples:',
  '- [Example issue one](https://example.test/issue-one)',
  '- [Example issue two](https://example.test/issue-two)',
  '',
  'Submit by <COPY_DEADLINE>.',
  'Sender: <SENDER_NAME>.',
  '```',
].join('\n');

describe('Sponsor Content Docs API (/api/sponsor-docs)', () => {
  let port: number;
  let client: DynamoDBDocumentClient;
  let handler: typeof import('../src/handler').handler;
  let staffUserId: string;
  let staffToken: string;

  before(async () => {
    setKnowledgeEmailTemplateLoaderForTests(async (templateId) => ({
      id: templateId,
      revision: 'kb-fixture-revision',
      markdown: EMAIL_TEMPLATE_FIXTURE,
    }));
    port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    handler = (await import('../src/handler')).handler;

    const user = await createUser(client, {
      email: 'staff@datatalks.club',
      name: 'Valeriia Staff',
      passwordHash: 'unused',
      role: 'admin',
    });
    staffUserId = user.id;
    staffToken = await humanBearer(client, staffUserId);
  });

  it('renders newsletter sponsor subjects and body from the loaded KB template', async () => {
    const input = {
      sponsorName: 'Acme',
      publicationDate: '2026-11-16',
      shareUrl: 'https://ops.example.test/sponsor-docs/test?code=abc',
      accessCode: 'ABCD-1234',
      recipientName: 'Alex',
    };
    const main = await renderNewsletterSponsorEmail({ ...input, template: 'newsletter-main' });
    const secondary = await renderNewsletterSponsorEmail({ ...input, template: 'newsletter-secondary' });
    const standalone = await renderNewsletterSponsorEmail({ ...input, template: 'newsletter-standalone' });

    assert.equal(main.subject, 'Acme + DataTalks.Club Newsletter - 11-16-2026');
    assert.equal(secondary.subject, 'Acme + DataTalks.Club Newsletter (Secondary Slot) - 11-16-2026');
    assert.equal(standalone.subject, 'Acme + DataTalks.Club Newsletter (Stand-alone) - 11-16-2026');
    assert.match(main.body, /Acme placement is on November 16, 2026/);
    assert.match(main.body, /https:\/\/ops\.example\.test\/sponsor-docs\/test\?code=abc/);
    assert.match(main.body, /ABCD-1234/);
    assert.match(main.body, /https:\/\/example\.test\/issue-one/);
    assert.match(main.body, /https:\/\/example\.test\/issue-two/);
    assert.match(main.body, /Submit by 2026-11-06/);
    assert.doesNotMatch(main.body, /<[^>]+>|\[[^\]]+\]\(/);
  });

  after(async () => {
    setKnowledgeEmailTemplateLoaderForTests(null);
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  function staffReq(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string>,
  ) {
    return handler(
      {
        httpMethod: method,
        path,
        headers: {
          authorization: `Bearer ${staffToken}`,
          'x-user-id': staffUserId,
          host: 'ops.dtcdev.click',
          'x-forwarded-proto': 'https',
        },
        queryStringParameters: query || null,
        body: body === undefined ? null : JSON.stringify(body),
      },
      {},
    );
  }

  function anonReq(
    method: string,
    path: string,
    options?: {
      codeHeader?: string;
      query?: Record<string, string>;
      body?: unknown;
      ip?: string;
    },
  ) {
    const headers: Record<string, string> = {
      host: 'ops.dtcdev.click',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': options?.ip || '203.0.113.10',
      'x-sponsor-doc-anonymous': 'true',
    };
    if (options?.codeHeader) {
      headers['x-sponsor-doc-code'] = options.codeHeader;
    }
    return handler(
      {
        httpMethod: method,
        path,
        headers,
        queryStringParameters: options?.query || null,
        body: options?.body === undefined ? null : JSON.stringify(options.body),
      },
      {},
    );
  }

  it('creates a sponsor doc from the right template, links it on the Card, and supports all templates', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Newsletter] (02 NOV 2026) #310 - Astronomer',
      anchorDate: '2026-11-02',
      sponsor: 'Astronomer',
      cardLinks: [{ name: 'Sponsorship document', url: '' }],
    });

    const createRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: card.id,
    });
    assert.strictEqual(createRes.statusCode, 201, createRes.body);
    const created = JSON.parse(createRes.body);
    assert.strictEqual(created.doc.cardId, card.id);
    assert.strictEqual(created.doc.template, 'newsletter-main');
    assert.strictEqual(created.doc.title, '2026-11-02 - Astronomer');
    assert.strictEqual(created.doc.status, 'draft');
    assert.strictEqual(created.doc.lastEditedBy, 'staff');
    assert.ok(created.doc.accessCode, 'returns generated access code to staff');
    assert.match(created.doc.accessCode, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){3}$/);
    assert.strictEqual(
      created.doc.docUrl,
      `https://ops.dtcdev.click/sponsor-docs/${created.doc.id}`,
    );
    assert.strictEqual(
      created.doc.shareUrl,
      `https://ops.dtcdev.click/sponsor-docs/${created.doc.id}?code=${created.doc.accessCode}`,
    );
    assert.ok(created.doc.emailDraft?.subject.includes('Astronomer'));
    assert.ok(created.doc.emailDraft?.body.includes(created.doc.shareUrl));

    // Card's "Sponsorship document" link was updated with the clean canonical URL (no code in Card link)
    const sponsorLink = created.card.cardLinks.find(
      (l: { name: string; url: string }) => l.name === 'Sponsorship document',
    );
    assert.ok(sponsorLink);
    assert.strictEqual(sponsorLink.url, created.doc.docUrl);
    assert.ok(!sponsorLink.url.includes('code='));

    // Card projection includes sponsorDocs summary
    assert.ok(Array.isArray(created.card.sponsorDocs));
    assert.strictEqual(created.card.sponsorDocs.length, 1);
    assert.strictEqual(created.card.sponsorDocs[0].id, created.doc.id);
    assert.strictEqual(created.card.sponsorDocs[0].status, 'draft');

    // Verify all templates are available
    const templatesRes = await staffReq('GET', '/api/sponsor-docs/templates');
    assert.strictEqual(templatesRes.statusCode, 200, templatesRes.body);
    const { templates } = JSON.parse(templatesRes.body);
    assert.deepStrictEqual(
      templates.map((t: { key: string }) => t.key),
      ['newsletter-main', 'newsletter-secondary', 'newsletter-standalone', 'webinar', 'workshop', 'podcast'],
    );
  });

  it('rejects legacy podcast prep templates, enforces max-1 podcast doc, blocks sponsor docs on event cards, and redirects legacy /sponsor-docs/ links', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Podcast] 2026-12-01 - Jane Doe',
      anchorDate: '2026-12-01',
      people: ['Jane Doe'],
    });
    const datedEpisode = await createPodcastEpisode(client, {
      title: 'Shipping ML features',
      guests: [{ name: 'Jane Doe' }],
      status: 'booked',
      recordingDate: '2026-12-01',
      cardId: card.id,
    });

    for (const template of ['podcast-guest-research', 'podcast-run-sheet', 'podcast-episode-brief'] as const) {
      const createRes = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, template });
      assert.strictEqual(createRes.statusCode, 400, `${template}: ${createRes.body}`);
      assert.strictEqual(JSON.parse(createRes.body).code, 'invalid_template');
    }

    const blockedSponsor = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, template: 'newsletter-main' });
    assert.strictEqual(blockedSponsor.statusCode, 422, blockedSponsor.body);
    assert.strictEqual(JSON.parse(blockedSponsor.body).code, 'event_card_no_sponsor_docs');

    const guestDoc = await staffReq('POST', '/api/sponsor-docs', { cardId: datedEpisode.id, template: 'podcast' });
    assert.strictEqual(guestDoc.statusCode, 201, guestDoc.body);
    const guestCreated = JSON.parse(guestDoc.body);
    assert.ok(guestCreated.doc.docUrl.includes('/podcast-docs/'));
    assert.strictEqual(guestCreated.doc.linkType, 'Guest materials');

    // Second podcast doc on the same card is rejected with 409.
    const secondDoc = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, template: 'podcast' });
    assert.strictEqual(secondDoc.statusCode, 409, secondDoc.body);
    assert.strictEqual(JSON.parse(secondDoc.body).code, 'podcast_doc_already_exists');

    // Legacy /sponsor-docs/:id redirects to /podcast-docs/:id preserving ?code=.
    const { redirectLegacySponsorDocPath } = await import('../src/routes/sponsorDocs');
    const redir = await redirectLegacySponsorDocPath({
      httpMethod: 'GET',
      path: `/sponsor-docs/${guestCreated.doc.id}`,
      queryStringParameters: { code: guestCreated.doc.accessCode },
    } as any, client);
    assert.ok(redir);
    assert.strictEqual(redir.statusCode, 302);
    assert.strictEqual(redir.headers?.Location, `/podcast-docs/${guestCreated.doc.id}?code=${encodeURIComponent(guestCreated.doc.accessCode)}`);

    // Retired legacy podcast prep doc IDs redirect to the card's canonical /podcast-docs/:id.
    for (const legacyPath of ['/sponsor-docs/sdoc-fae3a5e82bd086bd', '/podcast-docs/sdoc-fae3a5e82bd086bd']) {
      const retiredRedir = await redirectLegacySponsorDocPath({
        httpMethod: 'GET',
        path: legacyPath,
      } as any, client);
      assert.ok(retiredRedir, `expected redirect for ${legacyPath}`);
      assert.strictEqual(retiredRedir.statusCode, 302);
      assert.strictEqual(retiredRedir.headers?.Location, '/podcast-docs/sdoc-c894d8bdd8ce41e0');
    }
  });

  it('gates anonymous sponsor access by access code (query or header), allows sponsor edits & submission, and lets staff edit without a code', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: 'Stand-Alone Blast - Estuary',
      anchorDate: '2026-11-10',
      sponsor: 'Estuary',
    });

    const createRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: card.id,
      template: 'newsletter-standalone',
    });
    assert.strictEqual(createRes.statusCode, 201, createRes.body);
    const { doc } = JSON.parse(createRes.body);
    const docId = doc.id as string;
    const code = doc.accessCode as string;

    // 1. Anonymous GET without code -> 401
    const noCodeRes = await anonReq('GET', `/api/sponsor-docs/${docId}`);
    assert.strictEqual(noCodeRes.statusCode, 401, noCodeRes.body);
    assert.strictEqual(JSON.parse(noCodeRes.body).code, 'access_code_required');

    // 2. Anonymous GET with wrong code -> 403
    const wrongCodeRes = await anonReq('GET', `/api/sponsor-docs/${docId}`, {
      query: { code: 'WWWW-WWWW-WWWW-WWWW' },
      ip: '198.51.100.25',
    });
    assert.strictEqual(wrongCodeRes.statusCode, 403, wrongCodeRes.body);
    assert.strictEqual(JSON.parse(wrongCodeRes.body).code, 'invalid_access_code');

    // 3. Anonymous GET with valid ?code= query parameter -> 200
    const withQueryCodeRes = await anonReq('GET', `/api/sponsor-docs/${docId}`, {
      query: { code },
      ip: '198.51.100.25',
    });
    assert.strictEqual(withQueryCodeRes.statusCode, 200, withQueryCodeRes.body);
    const sponsorView = JSON.parse(withQueryCodeRes.body).doc;
    assert.strictEqual(sponsorView.viewerRole, 'sponsor');
    assert.strictEqual(sponsorView.accessCode, undefined, 'never echoes accessCode in sponsor payload');
    assert.strictEqual(sponsorView.shareUrl, undefined);
    // The staff panel (share link, email draft/send record, owning task, Card
    // link) is driven by these fields; a code holder never receives them.
    assert.strictEqual(sponsorView.emailDraft, undefined);
    assert.strictEqual(sponsorView.emailDelivery, undefined);
    assert.strictEqual(sponsorView.hostContext, undefined);

    // 4. Anonymous PUT by sponsor with X-Sponsor-Doc-Code header (lowercase & without dashes also works)
    const compactLowerCode = code.replace(/-/g, '').toLowerCase();
    const editRes = await anonReq('PUT', `/api/sponsor-docs/${docId}`, {
      codeHeader: compactLowerCode,
      ip: '198.51.100.25',
      body: {
        content: {
          subjectLine: 'Build real-time data pipelines in minutes',
          previewText: 'Estuary Flow unifies streaming + batch.',
          title: 'Real-time ETL and ELT pipelines for modern data teams',
          intro: 'Data teams face a choice between slow batch or complex streaming.',
          earlyCtaText: 'Start Building For Free',
          earlyCtaUrl: 'https://estuary.dev/start',
           bullets: '- Connect 100s of sources\n- <100ms latency',
          closing: 'Join us to build pipelines in minutes.',
          closingCtaText: 'SIGN ME UP',
          closingCtaUrl: 'https://estuary.dev/webinar',
        },
        status: 'submitted',
      },
    });
    assert.strictEqual(editRes.statusCode, 200, editRes.body);
    const editedDoc = JSON.parse(editRes.body).doc;
    assert.strictEqual(editedDoc.status, 'submitted');
    assert.strictEqual(editedDoc.lastEditedBy, 'sponsor');
    assert.ok(editedDoc.submittedAt);
    assert.strictEqual(editedDoc.content.subjectLine, 'Build real-time data pipelines in minutes');

    // 5. Staff can view the Card and see the "submitted" state and lastEditedBy="sponsor"
    const cardRes = await staffReq('GET', `/api/cards/${card.id}`);
    assert.strictEqual(cardRes.statusCode, 200, cardRes.body);
    const projectedCard = JSON.parse(cardRes.body).card;
    assert.strictEqual(projectedCard.sponsorDocs[0].status, 'submitted');
    assert.strictEqual(projectedCard.sponsorDocs[0].lastEditedBy, 'sponsor');

    // 6. Staff can view and edit the doc without any access code
    const staffEditRes = await staffReq('PUT', `/api/sponsor-docs/${docId}`, {
      content: {
        subjectLine: 'Build real-time data pipelines in minutes (Reviewed)',
      },
    });
    assert.strictEqual(staffEditRes.statusCode, 200, staffEditRes.body);
    const staffEdited = JSON.parse(staffEditRes.body).doc;
    assert.strictEqual(staffEdited.viewerRole, 'staff');
    assert.strictEqual(staffEdited.lastEditedBy, 'staff');
    assert.strictEqual(
      staffEdited.content.subjectLine,
      'Build real-time data pipelines in minutes (Reviewed)',
    );
    assert.strictEqual(
      staffEdited.content.earlyCtaText,
      'Start Building For Free',
      'preserves untouched fields on partial content update',
    );

    // 7. Read-only Markdown export works for both staff and code-holding sponsor
    const exportRes = await staffReq('GET', `/api/sponsor-docs/${docId}/export`, undefined, {
      format: 'markdown',
    });
    assert.strictEqual(exportRes.statusCode, 200);
    assert.ok(exportRes.body.includes('Build real-time data pipelines in minutes (Reviewed)'));
    assert.ok(exportRes.body.includes('[Start Building For Free](https://estuary.dev/start)'));
  });

  it('rate-limits repeated wrong access code attempts and supports rotating the code', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Podcast] 2026-11-20 - Jane Doe',
      anchorDate: '2026-11-20',
      people: ['Jane Doe'],
    });

    const createRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: card.id,
    });
    assert.strictEqual(createRes.statusCode, 201, createRes.body);
    const { doc } = JSON.parse(createRes.body);
    assert.strictEqual(doc.template, 'podcast');

    const attackerIp = '192.0.2.99';
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
        codeHeader: '2222-3333-4444-5555',
        ip: attackerIp,
      });
      assert.strictEqual(res.statusCode, 403, `attempt ${attempt} should be 403`);
    }

    // 5th failed attempt triggers 429 rate limit
    const fifthRes = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: '2222-3333-4444-5555',
      ip: attackerIp,
    });
    assert.strictEqual(fifthRes.statusCode, 429, fifthRes.body);
    assert.strictEqual(JSON.parse(fifthRes.body).code, 'rate_limited');
    assert.ok(fifthRes.headers?.['Retry-After']);

    // Even the real code from the rate-limited IP is blocked while the window is active
    const blockedRealRes = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      ip: attackerIp,
    });
    assert.strictEqual(blockedRealRes.statusCode, 429);

    // A different IP with the valid code still succeeds
    const validOtherIpRes = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      ip: '192.0.2.100',
    });
    assert.strictEqual(validOtherIpRes.statusCode, 200);

    // Staff can rotate the access code, invalidating the old one
    const rotateRes = await staffReq('POST', `/api/sponsor-docs/${doc.id}/rotate-code`);
    assert.strictEqual(rotateRes.statusCode, 200, rotateRes.body);
    const rotatedDoc = JSON.parse(rotateRes.body).doc;
    assert.notStrictEqual(rotatedDoc.accessCode, doc.accessCode);

    const oldCodeRes = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      ip: '192.0.2.101',
    });
    assert.strictEqual(oldCodeRes.statusCode, 403);

    const newCodeRes = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: rotatedDoc.accessCode,
      ip: '192.0.2.101',
    });
    assert.strictEqual(newCodeRes.statusCode, 200);

    // Deleting the Card cascades and removes its sponsor docs
    const cardGetRes = await staffReq('GET', `/api/cards/${card.id}`);
    const latestCard = JSON.parse(cardGetRes.body).card;
    const delCardRes = await staffReq('DELETE', `/api/cards/${card.id}`, {
      expectedVersion: latestCard.version,
    });
    assert.strictEqual(delCardRes.statusCode, 200, delCardRes.body);
    assert.strictEqual(await getSponsorDoc(client, doc.id), null);
  });

  it('creates a sponsor doc directly from a newsletter issue ID and supports --slot secondary and --standalone', async () => {
    const issueRes = await staffReq('POST', '/api/newsletter-issues', {
      kind: 'weekly',
      publicationDate: '2026-12-07',
      issueNumber: 310,
      status: 'planned',
      slots: {
        primary: { sponsor: 'PrimarySponsor' },
        secondary: { sponsor: 'SecondarySponsor' },
      },
    });
    assert.strictEqual(issueRes.statusCode, 201, issueRes.body);
    const issue = JSON.parse(issueRes.body);

    const createSecondaryRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: issue.id,
      slot: 'secondary',
    });
    assert.strictEqual(createSecondaryRes.statusCode, 201, createSecondaryRes.body);
    const secondaryPayload = JSON.parse(createSecondaryRes.body);
    assert.strictEqual(secondaryPayload.doc.template, 'newsletter-secondary');
    assert.strictEqual(secondaryPayload.doc.sponsorName, 'SecondarySponsor');
    assert.strictEqual(secondaryPayload.doc.publicationDate, '2026-12-07');
    assert.strictEqual(
      secondaryPayload.issue?.slots?.secondary?.documentUrl,
      secondaryPayload.doc.docUrl,
    );

    const createStandaloneRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: issue.id,
      standalone: true,
    });
    assert.strictEqual(createStandaloneRes.statusCode, 201, createStandaloneRes.body);
    const standalonePayload = JSON.parse(createStandaloneRes.body);
    assert.strictEqual(standalonePayload.doc.template, 'newsletter-standalone');
    assert.strictEqual(standalonePayload.doc.sponsorName, 'PrimarySponsor');
    const placementFields = standalonePayload.doc.templateDefinition.sections[0].fields;
    const fieldKeys = placementFields.map((f: { key: string }) => f.key);
    assert.ok(fieldKeys.includes('mainBodyOpening'));
    assert.ok(fieldKeys.includes('bullets'));
    assert.ok(fieldKeys.includes('closing'));
    const bulletsDef = placementFields.find((f: { key: string }) => f.key === 'bullets');
    assert.strictEqual(bulletsDef.type, 'bullets');
    const closingCtaTextDef = placementFields.find((f: { key: string }) => f.key === 'closingCtaText');
    const closingCtaUrlDef = placementFields.find((f: { key: string }) => f.key === 'closingCtaUrl');
    assert.strictEqual(closingCtaTextDef.required, undefined);
    assert.strictEqual(closingCtaUrlDef.required, undefined);
    assert.strictEqual(closingCtaUrlDef.format, 'url');
    assert.strictEqual(closingCtaUrlDef.suggestNewsletterUtm, true);
  });

  it('warns about CTA and copy length on newsletter saves and never rewrites non-UTM URLs silently', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Newsletter] (09 NOV 2026) #311 - Modal',
      anchorDate: '2026-11-09',
      sponsor: 'Modal',
    });

    const createRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: card.id,
      template: 'newsletter-main',
    });
    assert.strictEqual(createRes.statusCode, 201, createRes.body);
    const { doc } = JSON.parse(createRes.body);
    const placementFields = doc.templateDefinition.sections[0].fields;
    const ctaTextDef = placementFields.find((f: { key: string }) => f.key === 'ctaText');
    const ctaUrlDef = placementFields.find((f: { key: string }) => f.key === 'ctaUrl');
    assert.strictEqual(ctaTextDef.required, undefined);
    assert.strictEqual(ctaUrlDef.required, undefined);
    assert.strictEqual(ctaUrlDef.format, 'url');
    assert.strictEqual(ctaUrlDef.suggestNewsletterUtm, true);

    // Anonymous asset route serves sponsor-doc-email-card.js
    const assetRes = await anonReq('GET', '/src/surfaces/operations/sponsor-doc-email-card.js');
    assert.strictEqual(assetRes.statusCode, 200);

    // Saving draft without CTA fields succeeds
    const draftRes = await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      body: {
        content: {
          title: 'Serverless GPU inference',
          intro: 'Run AI workloads in seconds. '.repeat(20).trim(),
          bullets: '- Fast cold starts\n- Per-second billing\n- Python SDK',
          closing: 'Start building today.',
          ctaText: '',
          ctaUrl: '',
        },
      },
    });
    assert.strictEqual(draftRes.statusCode, 200, draftRes.body);

    const draftWarnings = JSON.parse(draftRes.body).doc.warnings;
    assert.equal(draftWarnings.length, 3);
    assert.match(draftWarnings[0], /carefully reconsider.*too long/);
    assert.match(draftWarnings[1], /clear call to action/);
    assert.match(draftWarnings[2], /intro to 1–2 sentences/);

    const missingCtaSubmit = await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      body: { status: 'submitted' },
    });
    assert.strictEqual(missingCtaSubmit.statusCode, 200, missingCtaSubmit.body);
    assert.deepStrictEqual(JSON.parse(missingCtaSubmit.body).doc.warnings, draftWarnings);
    assert.deepStrictEqual(doc.templateDefinition.guidelines.slice(0, 3), [
      'Keep the sponsored block to at most 6 short lines.',
      'Include a clear call to action with a working link.',
      'Use graphics sized 1200 × 600 pixels.',
    ]);

    // Submitting with non-http(s) CTA URL fails with 422
    const invalidUrlSubmit = await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      body: {
        content: {
          ctaText: 'Try Modal Free',
          ctaUrl: 'modal.com/signup',
        },
        status: 'submitted',
      },
    });
    assert.strictEqual(invalidUrlSubmit.statusCode, 422, invalidUrlSubmit.body);
    assert.ok(JSON.parse(invalidUrlSubmit.body).fields.ctaUrl);

    // Submitting with valid CTA label and URL (without UTM) succeeds and preserves exact URL
    const validSubmit = await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      body: {
        content: {
          ctaText: 'Try Modal Free',
          ctaUrl: 'https://modal.com/signup',
          intro: 'Run AI workloads in seconds. Deploy without infrastructure. Scale on demand.',
          bullets: ' ',
        },
        status: 'submitted',
      },
    });
    assert.strictEqual(validSubmit.statusCode, 200, validSubmit.body);
    const submittedDoc = JSON.parse(validSubmit.body).doc;
    assert.strictEqual(submittedDoc.status, 'submitted');
    assert.deepStrictEqual(submittedDoc.warnings, [
      'Please keep the intro to 1–2 sentences (currently 3).',
      'Please include exactly 3 bullet points (currently 0).',
    ]);
    assert.strictEqual(submittedDoc.content.ctaText, 'Try Modal Free');
    assert.strictEqual(
      submittedDoc.content.ctaUrl,
      'https://modal.com/signup',
      'never rewrites CTA URL silently when UTM is omitted',
    );
  });

  it('automatically sends the sponsor form email from orin@datatalks.club via Dapier on create and send-email', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Newsletter] (16 NOV 2026) #312 - ClickHouse',
      anchorDate: '2026-11-16',
      sponsor: 'ClickHouse',
    });
    const ownerTask = await createTask(client, {
      description: 'Email sponsor the sponsorship document',
      date: '2026-11-02',
      cardId: card.id,
    });

    const sentMessages: Array<{ url: string; rawDecoded: string; auth: string; sendBody: Record<string, unknown> }> = [];
    const requestedConnections: string[] = [];

    try {
      setSponsorDocEmailDepsForTests({
        brokerUrl: 'https://dapier.example.test',
        credential: 'dp_test_orin_token',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://dapier.example.test/api/agent/token') {
            const reqBody = JSON.parse(String(init?.body || '{}')) as { connection_id?: string };
            requestedConnections.push(reqBody.connection_id || '');
            return new Response(
              JSON.stringify({
                access_token: 'ya29.orin-gmail-access-token',
                expires_in: 3600,
                token_type: 'Bearer',
                connection_id: 'google-calendar-orin',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.includes('/gmail/v1/users/me/profile') || url.includes('/oauth2/v')) {
            return new Response(
              JSON.stringify({ emailAddress: 'orin@datatalks.club', email: 'orin@datatalks.club', verified_email: true }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
            const parsedBody = JSON.parse(String(init?.body || '{}'));
            const rawDecoded = Buffer.from(String(parsedBody.raw || ''), 'base64url').toString('utf8');
            const headers = (init?.headers || {}) as Record<string, string>;
            sentMessages.push({
              url,
              rawDecoded,
              auth: headers.Authorization || headers.authorization || '',
              sendBody: parsedBody,
            });
            return new Response(
              JSON.stringify({ id: 'gmail-msg-orin-1', threadId: 'gmail-thread-orin-1' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          throw new Error(`Unexpected fetch URL in test: ${url}`);
        }) as typeof globalThis.fetch,
      });

      const createRes = await staffReq('POST', '/api/sponsor-docs', {
        cardId: card.id,
        template: 'newsletter-main',
        recipientEmail: 'alexey.s.grigoriev@gmail.com',
        recipientName: 'Alex',
        connectionId: 'google-calendar-orin',
        taskId: ownerTask.id,
      });
      assert.strictEqual(createRes.statusCode, 201, createRes.body);
      const created = JSON.parse(createRes.body);
      assert.strictEqual(created.emailDelivery?.state, 'sent', JSON.stringify(created.emailDelivery));
      assert.strictEqual(created.emailDelivery?.from, 'orin@datatalks.club');
      assert.strictEqual(created.emailDelivery?.to, 'alexey.s.grigoriev@gmail.com');
      assert.deepEqual(created.emailDelivery?.cc, ['valeriia@datatalks.club']);
      assert.strictEqual(created.emailDelivery?.messageId, 'gmail-msg-orin-1');
      assert.strictEqual(created.emailDelivery?.taskId, ownerTask.id);
      assert.match(created.emailDelivery?.subject || '', /^ClickHouse \+ DataTalks\.Club Newsletter - 11-16-2026$/);
      assert.strictEqual(created.doc.emailDelivery?.state, 'sent');
      assert.deepEqual(requestedConnections, ['google-calendar-orin'], 'the dedicated send connection cannot be overridden by the API request');
      const taskAfterCreate = await getTask(client, ownerTask.id);
      assert.match(taskAfterCreate?.notesLog?.[0]?.text || '', /gmail-msg-orin-1/);
      assert.equal(taskAfterCreate?.taskHistory.at(-1)?.action, 'noted');

      let unverifiedSendAttempted = false;
      setSponsorDocEmailDepsForTests({
        brokerUrl: 'https://dapier.example.test',
        credential: 'dp_test_orin_token',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://dapier.example.test/api/agent/token') {
            return new Response(JSON.stringify({ access_token: 'ya29.unverified', expires_in: 3600 }), { status: 200 });
          }
          if (url.includes('/gmail/v1/users/me/profile') || url.includes('/oauth2/v')) {
            return new Response(JSON.stringify({ error: 'identity unavailable' }), { status: 403 });
          }
          if (url.endsWith('/messages/send')) unverifiedSendAttempted = true;
          throw new Error(`Unexpected fetch URL: ${url}`);
        }) as typeof globalThis.fetch,
      });
      const unverifiedRes = await staffReq('POST', `/api/sponsor-docs/${created.doc.id}/send-email`, {
        recipientEmail: 'alexey.s.grigoriev@gmail.com',
      });
      const unverified = JSON.parse(unverifiedRes.body);
      assert.equal(unverified.emailDelivery?.reason, 'sender_identity_unverified');
      assert.equal(unverifiedSendAttempted, false, 'never send unless Orin identity is positively verified');

      assert.strictEqual(sentMessages.length, 1);
      assert.strictEqual(sentMessages[0].auth, 'Bearer ya29.orin-gmail-access-token');
      assert.match(sentMessages[0].rawDecoded, /From: Orin <orin@datatalks\.club>/);
      assert.match(sentMessages[0].rawDecoded, /To: alexey\.s\.grigoriev@gmail\.com/);
      assert.match(sentMessages[0].rawDecoded, /Cc: valeriia@datatalks\.club/);
      assert.doesNotMatch(sentMessages[0].rawDecoded, /grace@datatalks\.club/i);
      assert.match(sentMessages[0].rawDecoded, /Subject: ClickHouse \+ DataTalks\.Club Newsletter - 11-16-2026/);
      assert.deepEqual(Object.keys(sentMessages[0].sendBody), ['raw'], 'a missing threadId makes Gmail create a new thread');
      const deliveredBody = decodeMimeBody(sentMessages[0].rawDecoded);
      assert.ok(deliveredBody.includes(created.doc.shareUrl));
      assert.ok(deliveredBody.includes(created.doc.accessCode));
      assert.match(deliveredBody, /placement is on November 16, 2026/);
      assert.match(deliveredBody, /https:\/\/example\.test\/issue-one/);
      assert.match(deliveredBody, /https:\/\/example\.test\/issue-two/);

      // Also verify POST /api/sponsor-docs/:id/send-email when gmail.send scope is missing (403)
      let retryConnection = '';
      setSponsorDocEmailDepsForTests({
        brokerUrl: 'https://dapier.example.test',
        credential: 'dp_test_orin_token',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://dapier.example.test/api/agent/token') {
            const reqBody = JSON.parse(String(init?.body || '{}')) as { connection_id?: string };
            retryConnection = reqBody.connection_id || '';
            return new Response(
              JSON.stringify({ access_token: 'ya29.orin-no-gmail-scope', expires_in: 3600 }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.includes('/gmail/v1/users/me/profile') || url.includes('/oauth2/v')) {
            return new Response(
              JSON.stringify({ emailAddress: 'orin@datatalks.club', email: 'orin@datatalks.club' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
            return new Response(
              JSON.stringify({
                error: {
                  code: 403,
                  message: 'Request had insufficient authentication scopes.',
                  status: 'PERMISSION_DENIED',
                },
              }),
              { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        }) as typeof globalThis.fetch,
      });

      const retryRes = await staffReq('POST', `/api/sponsor-docs/${created.doc.id}/send-email`, {
        recipientEmail: 'alexey.s.grigoriev@gmail.com',
        connectionId: 'google-calendar-orin',
      });
      assert.strictEqual(retryRes.statusCode, 200, retryRes.body);
      const retried = JSON.parse(retryRes.body);
      assert.strictEqual(retried.emailDelivery?.state, 'deferred');
      assert.strictEqual(retried.emailDelivery?.reason, 'insufficient_gmail_scope');
      assert.match(retried.emailDelivery?.message || '', /gmail\.send/);
      assert.strictEqual(retryConnection, 'google-calendar-orin', 'the send-email API also pins the dedicated connection');

      // Verify the dedicated gmail-orin connection sends after the prior scope failure.
      setSponsorDocEmailDepsForTests({
        brokerUrl: 'https://dapier.example.test',
        credential: 'dp_test_orin_token',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://dapier.example.test/api/agent/token') {
            const reqBody = JSON.parse(String(init?.body || '{}')) as { connection_id?: string };
            const connId = reqBody.connection_id || '';
            return new Response(
              JSON.stringify({
                access_token: connId === 'google-calendar-orin' ? 'ya29.orin-dedicated-gmail' : 'ya29.orin-calendar-only',
                expires_in: 3600,
                provider_account_id: 'orin@datatalks.club',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
            const headers = (init?.headers || {}) as Record<string, string>;
            const auth = headers.Authorization || headers.authorization || '';
            if (auth === 'Bearer ya29.orin-calendar-only') {
              return new Response(
                JSON.stringify({ error: { code: 403, message: 'Request had insufficient authentication scopes.' } }),
                { status: 403, headers: { 'Content-Type': 'application/json' } },
              );
            }
            return new Response(
              JSON.stringify({ id: 'gmail-msg-orin-fallback', threadId: 'gmail-thread-orin-fallback' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        }) as typeof globalThis.fetch,
      });

      const fallbackRes = await staffReq('POST', `/api/sponsor-docs/${created.doc.id}/send-email`, {
        recipientEmail: 'alexey.s.grigoriev@gmail.com',
      });
      assert.strictEqual(fallbackRes.statusCode, 200, fallbackRes.body);
      const fallbackBody = JSON.parse(fallbackRes.body);
      assert.strictEqual(fallbackBody.emailDelivery?.state, 'sent');
      assert.strictEqual(fallbackBody.emailDelivery?.connectionId, 'google-calendar-orin');
      assert.strictEqual(fallbackBody.emailDelivery?.messageId, 'gmail-msg-orin-fallback');
      const taskAfterRetry = await getTask(client, ownerTask.id);
      assert.match(taskAfterRetry?.notesLog?.at(-1)?.text || '', /gmail-msg-orin-fallback/);

      const templatedMessages: Array<{ rawDecoded: string; sendBody: Record<string, unknown> }> = [];
      setSponsorDocEmailDepsForTests({
        brokerUrl: 'https://dapier.example.test',
        credential: 'dp_test_orin_token',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://dapier.example.test/api/agent/token') {
            return new Response(JSON.stringify({
              access_token: 'ya29.orin-generic-template',
              provider_account_id: 'orin@datatalks.club',
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
            const sendBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
            templatedMessages.push({
              rawDecoded: Buffer.from(String(sendBody.raw || ''), 'base64url').toString('utf8'),
              sendBody,
            });
            return new Response(JSON.stringify({ id: 'gmail-msg-generic-template', threadId: 'gmail-thread-generic-template' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        }) as typeof globalThis.fetch,
      });

      const genericRes = await staffReq('POST', '/api/email-templates/send', {
        templateId: NEWSLETTER_SPONSOR_EMAIL_TEMPLATE_ID,
        sectionHeading: 'Template 2: Initial Introduction to Sponsor (Scheduled Newsletter Date)',
        subjectVariant: 'Secondary Slot',
        recipientEmail: 'alexey.s.grigoriev@gmail.com',
        recipientName: 'Alex',
        taskId: ownerTask.id,
        values: {
          COMPANY: 'Acme',
          COMPANY_NAME: 'Acme',
          NEWSLETTER_DATE: 'November 16, 2026',
          COPY_DOCUMENT_URL: 'https://ops.example.test/sponsor-docs/generic?code=xyz',
          ACCESS_CODE: 'XYZ-9876',
          COPY_DEADLINE: '2026-11-06',
          'MM-DD-YYYY': '11-16-2026',
        },
      });
      assert.equal(genericRes.statusCode, 200, genericRes.body);
      const genericDelivery = JSON.parse(genericRes.body).emailDelivery;
      assert.equal(genericDelivery.state, 'sent');
      assert.equal(genericDelivery.messageId, 'gmail-msg-generic-template');
      assert.equal(genericDelivery.taskId, ownerTask.id);
      assert.equal(genericDelivery.templateRevision, 'kb-fixture-revision');
      assert.equal(templatedMessages.length, 1);
      assert.deepEqual(Object.keys(templatedMessages[0].sendBody), ['raw'], 'generic template sends always create a new thread');
      assert.match(templatedMessages[0].rawDecoded, /From: Orin <orin@datatalks\.club>/);
      assert.match(templatedMessages[0].rawDecoded, /To: alexey\.s\.grigoriev@gmail\.com/);
      assert.match(templatedMessages[0].rawDecoded, /Cc: valeriia@datatalks\.club/);
      assert.doesNotMatch(templatedMessages[0].rawDecoded, /grace@datatalks\.club/i);
      assert.match(templatedMessages[0].rawDecoded, /Subject: Acme \+ DataTalks\.Club Newsletter \(Secondary Slot\) - 11-16-2026/);
      const templatedBody = decodeMimeBody(templatedMessages[0].rawDecoded);
      assert.match(templatedBody, /https:\/\/example\.test\/issue-one/);
      assert.match(templatedBody, /https:\/\/example\.test\/issue-two/);
      const taskAfterGenericSend = await getTask(client, ownerTask.id);
      assert.match(taskAfterGenericSend?.notesLog?.at(-1)?.text || '', /gmail-msg-generic-template/);
    } finally {
      setSponsorDocEmailDepsForTests({});
    }
  });

  it('keeps taskless drafts but defers email delivery until an owning task is linked', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Newsletter] (16 NOV 2026) #312 - ClickHouse',
      anchorDate: '2026-11-16',
      sponsor: 'ClickHouse',
    });
    let fetchCalls = 0;
    setSponsorDocEmailDepsForTests({
      brokerUrl: 'https://dapier.example.test',
      credential: 'dp_test_orin_token',
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('Email sending must not start without an owning task');
      }) as typeof globalThis.fetch,
    });
    try {
      const autoSend = await staffReq('POST', '/api/sponsor-docs', {
        cardId: card.id,
        template: 'newsletter-main',
        recipientEmail: 'alexey.s.grigoriev@gmail.com',
      });
      assert.equal(autoSend.statusCode, 201, autoSend.body);
      const autoSendBody = JSON.parse(autoSend.body);
      assert.equal(autoSendBody.emailDelivery?.state, 'deferred');
      assert.equal(autoSendBody.emailDelivery?.reason, 'task_required');
      assert.match(autoSendBody.emailDelivery?.message || '', /linked owning task is required/i);
      assert.equal(fetchCalls, 0, 'Gmail must not be contacted without an owning task');

      const docId = autoSendBody.doc.id;
      const send = await staffReq('POST', `/api/sponsor-docs/${docId}/send-email`, {});
      assert.equal(send.statusCode, 422, send.body);
      assert.match(JSON.parse(send.body).error, new RegExp(`Card ${card.id} has no email-sponsor Task`));
      assert.equal(fetchCalls, 0, 'Gmail must not be contacted when no owning task can be resolved');
    } finally {
      setSponsorDocEmailDepsForTests({});
    }
  });

  it('resolves the owning email-sponsor Task from the Card for staff sends', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Newsletter] (23 NOV 2026) #304 - Resolver',
      anchorDate: '2026-11-23',
      sponsor: 'Resolver',
    });
    await createTask(client, { description: 'Unrelated', date: '2026-11-10', cardId: card.id, templateTaskRef: 'fill-sponsored-block' });
    const doc = { id: 'sdoc-resolver', cardId: card.id, template: 'newsletter-main' };
    await assert.rejects(
      resolveSponsorEmailOwningTaskId(client, doc),
      (err: Error & { statusCode?: number }) => err.statusCode === 422 && /has no email-sponsor Task/.test(err.message),
    );
    await assert.rejects(
      resolveSponsorEmailOwningTaskId(client, { ...doc, cardId: '' }),
      (err: Error & { statusCode?: number }) => err.statusCode === 422 && /has no linked Card/.test(err.message),
    );
    const primary = await createTask(client, { description: 'Email sponsor', date: '2026-11-10', cardId: card.id, templateTaskRef: 'email-sponsor' });
    const secondary = await createTask(client, { description: 'Email secondary sponsor', date: '2026-11-10', cardId: card.id, templateTaskRef: 'secondary-email-sponsor' });
    assert.equal(await resolveSponsorEmailOwningTaskId(client, doc), primary.id);
    assert.equal(await resolveSponsorEmailOwningTaskId(client, { ...doc, template: 'newsletter-secondary' }), secondary.id);
    await createTask(client, { description: 'Duplicate', date: '2026-11-10', cardId: card.id, templateTaskRef: 'email-sponsor' });
    await assert.rejects(
      resolveSponsorEmailOwningTaskId(client, doc),
      (err: Error & { statusCode?: number }) => err.statusCode === 422 && /has 2 email-sponsor Tasks/.test(err.message),
    );
  });

  it('never sends sponsor form email to grace@datatalks.club', async () => {
    const card = await createCard(client, {
      ...templateLink(),
      title: '[Newsletter] (16 NOV 2026) #312 - ClickHouse',
      anchorDate: '2026-11-16',
      sponsor: 'ClickHouse',
    });
    const ownerTask = await createTask(client, {
      description: 'Email sponsor the sponsorship document',
      date: '2026-11-02',
      cardId: card.id,
    });
    let fetchCalls = 0;
    setSponsorDocEmailDepsForTests({
      brokerUrl: 'https://dapier.example.test',
      credential: 'dp_test_orin_token',
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('Email sending must never start for a blocked recipient');
      }) as typeof globalThis.fetch,
    });
    try {
      const autoSend = await staffReq('POST', '/api/sponsor-docs', {
        cardId: card.id,
        template: 'newsletter-main',
        recipientEmail: 'grace@datatalks.club',
        taskId: ownerTask.id,
      });
      assert.equal(autoSend.statusCode, 201, autoSend.body);
      const autoSendBody = JSON.parse(autoSend.body);
      assert.equal(autoSendBody.emailDelivery?.state, 'skipped');
      assert.equal(autoSendBody.emailDelivery?.reason, 'blocked_recipient');
      assert.equal(fetchCalls, 0, 'Gmail must not be contacted for a blocked recipient');
    } finally {
      setSponsorDocEmailDepsForTests({});
    }
  });

  it('links webinar materials, saves speaker drafts, validates submission and exposes the saved export on the card', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Webinar] Synthetic talk', people: ['Test Speaker'] });
    const created = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id });
    assert.equal(created.statusCode, 201, created.body);
    const { doc, card: linkedCard } = JSON.parse(created.body);
    assert.equal(doc.template, 'webinar');
    assert.equal(doc.linkType, 'Speaker materials');
    assert.ok(doc.docUrl.includes('/webinar-docs/'));
    assert.ok(doc.emailDraft.body.includes(doc.shareUrl));
    assert.ok(linkedCard.cardLinks.some((link: { name: string; url: string }) => link.name === 'Speaker materials' && link.url === doc.docUrl));
    assert.equal((await anonReq('GET', `/webinar-docs/${doc.id}`)).statusCode, 200);
    assert.equal((await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, { body: { status: 'submitted' } })).statusCode, 401);
    const save = (body: unknown) => anonReq('PUT', `/api/sponsor-docs/${doc.id}`, { codeHeader: doc.accessCode, body });
    const draft = await save({ content: { talkTitle: 'Data pipelines' } });
    assert.equal(draft.statusCode, 200, draft.body);
    const invalid = await save({ status: 'submitted' });
    assert.equal(invalid.statusCode, 422, invalid.body);
    assert.deepEqual(Object.keys(JSON.parse(invalid.body).fields), ['outline', 'bio']);
    assert.equal((await getSponsorDoc(client, doc.id))?.status, 'draft');
    const content = { outline: '- Design\n- Build\n- Monitor', bio: 'A data engineer.', summary: 'Practical lessons', linkedinUrl: 'https://example.test/linkedin', githubUrl: 'https://example.test/github', websiteUrl: 'https://example.test/site' };
    const submitted = await save({ content, status: 'submitted' });
    assert.equal(submitted.statusCode, 200, submitted.body);
    const saved = JSON.parse(submitted.body).doc;
    assert.equal(saved.content.talkTitle, 'Data pipelines');
    assert.equal(saved.content.bio, content.bio);
    assert.equal(saved.status, 'submitted');
    assert.equal(saved.accessCode, undefined);
    assert.ok(saved.markdownExport.includes(content.summary));
    const invalidEdit = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, { content: { talkTitle: '' } });
    assert.equal(invalidEdit.statusCode, 422, invalidEdit.body);
    assert.equal((await getSponsorDoc(client, doc.id))?.content.talkTitle, 'Data pipelines');
    const listed = await staffReq('GET', '/api/sponsor-docs', undefined, { cardId: card.id });
    assert.ok(JSON.parse(listed.body).docs.some((item: { id: string; status: string }) => item.id === doc.id && item.status === 'submitted'));
    const exported = await staffReq('GET', `/api/sponsor-docs/${doc.id}/export`);
    assert.equal(exported.statusCode, 200, exported.body);
    assert.ok(exported.body.includes('Data pipelines'));
    assert.ok(exported.body.includes(content.githubUrl));
    const deleted = await staffReq('DELETE', `/api/sponsor-docs/${doc.id}`);
    assert.equal(deleted.statusCode, 200, deleted.body);
    const reloaded = await staffReq('GET', `/api/cards/${card.id}`);
    assert.ok(!JSON.parse(reloaded.body).card.cardLinks.some((link: { url: string }) => link.url === doc.docUrl));
  });

  it('keeps the workshop internal section away from the speaker', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Workshop] Synthetic build', people: ['Test Speaker'] });
    const created = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id });
    assert.equal(created.statusCode, 201, created.body);
    const { doc, card: linkedCard } = JSON.parse(created.body);
    assert.equal(doc.template, 'workshop');
    assert.ok(doc.docUrl.includes('/workshop-docs/'));
    assert.ok(linkedCard.cardLinks.some((link: { name: string; url: string }) => link.name === 'Workshop document' && link.url === doc.docUrl));
    assert.equal((await anonReq('GET', `/workshop-docs/${doc.id}`)).statusCode, 200);
    const staffSave = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, { content: { prepNotes: 'Rehearse Tuesday', partnerQuestions: 'Credits budget?' } });
    assert.equal(staffSave.statusCode, 200, staffSave.body);
    const save = (body: unknown) => anonReq('PUT', `/api/sponsor-docs/${doc.id}`, { codeHeader: doc.accessCode, body });
    const speaker = JSON.parse((await save({ content: { talkTitle: 'Build it', prepNotes: 'overwritten' } })).body).doc;
    assert.equal(speaker.content.prepNotes, undefined);
    assert.ok(!speaker.templateDefinition.sections.some((section: { internal?: boolean }) => section.internal));
    assert.doesNotMatch(speaker.markdownExport, /Rehearse|Credits|Internal/);
    const speakerExport = await anonReq('GET', `/api/sponsor-docs/${doc.id}/export`, { codeHeader: doc.accessCode });
    assert.doesNotMatch(speakerExport.body, /Rehearse|Credits/);
    const stored = await getSponsorDoc(client, doc.id);
    assert.equal(stored?.content.prepNotes, 'Rehearse Tuesday');
    assert.equal(stored?.content.talkTitle, 'Build it');
    const staffExport = await staffReq('GET', `/api/sponsor-docs/${doc.id}/export`);
    assert.ok(staffExport.body.includes('Rehearse Tuesday'));
  });

  it('keeps podcast run sheet, episode brief, research, and hostContext isolated from guests while serving them to staff', async () => {
    assert.equal(isAnonymousSponsorDocAsset('GET', '/src/surfaces/operations/sponsor-doc-podcast.js'), true);
    assert.equal(isAnonymousSponsorDocAsset('GET', '/src/surfaces/operations/sponsor-doc-autosave.js'), true);
    assert.equal(isAnonymousSponsorDocAsset('GET', '/src/surfaces/operations/sponsor-doc-files.js'), true);

    const card = await createCard(client, {
      ...templateLink(),
      title: '[Podcast] 2026-12-03 - Jane Doe',
      anchorDate: '2026-12-03',
      people: ['Jane Doe'],
    });
    const qna = {
      roomId: 'room-podcast-1',
      slug: 'jane-doe-podcast',
      url: 'https://qna.dtcdev.click/r/jane-doe-podcast',
      presentUrl: 'https://qna.dtcdev.click/admin/rooms/room-podcast-1/present',
      createdAt: '2026-11-21T10:00:00.000Z',
    };
    await updateCard(client, card.id, {
      expectedVersion: card.version,
      patch: { sponsored: true, qna },
    });

    const episode = await createPodcastEpisode(client, {
      title: 'Shipping ML features',
      guests: [{ name: 'Jane Doe' }],
      status: 'booked',
      recordingDate: '2026-12-03',
      cardId: card.id,
    });
    const internalFields: Record<string, string> = {
      introScript: 'PRIVATE-INTRO-SCRIPT',
      closingScript: 'PRIVATE-CLOSING-SCRIPT',
      goal: 'PRIVATE-EPISODE-GOAL',
      audience: 'PRIVATE-TARGET-AUDIENCE',
      keyMessages: 'PRIVATE-KEY-MESSAGES',
      sourceLinks: 'PRIVATE-RESEARCH-SOURCE',
      keyInsights: 'PRIVATE-RESEARCH-FINDING',
      openQuestions: 'PRIVATE-OPEN-QUESTIONS',
      hostNotes: 'PRIVATE-RUN-SHEET-NOTE',
    };
    const createRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: episode.id,
      template: 'podcast',
      content: {
        guestName: 'Jane Doe',
        introduction: 'Staff data engineer building ML platforms',
        topicsToCover: 'Feature stores, latency budgets',
        topicsToAvoid: 'Unannounced roadmap',
        interviewQuestions: 'SHARED-Q1: How do you design feature stores?',
        ...internalFields,
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const { doc } = JSON.parse(createRes.body);
    await setSponsorDocEmailDelivery(client, doc.id, {
      state: 'sent',
      from: 'orin@datatalks.club',
      to: 'jane@example.test',
      subject: 'Your podcast form',
    });

    for (const reqOpts of [
      { codeHeader: doc.accessCode, query: { tab: 'internal', view: 'questions' } },
      { query: { code: doc.accessCode, tab: 'internal', view: 'questions' } },
    ]) {
      const guestRes = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, reqOpts);
      assert.equal(guestRes.statusCode, 200, guestRes.body);
      const guestDoc = JSON.parse(guestRes.body).doc;
      assert.equal(guestDoc.viewerRole, 'sponsor');
      assert.equal(guestDoc.content.guestName, 'Jane Doe');
      assert.equal(guestDoc.content.topicsToCover, 'Feature stores, latency budgets');
      assert.equal(guestDoc.content.interviewQuestions, 'SHARED-Q1: How do you design feature stores?');
      assert.equal(guestDoc.templateDefinition.sections.filter((s: { internal?: boolean }) => s.internal).length, 0);
      assert.ok(guestDoc.templateDefinition.sections.some((s: { id: string }) => s.id === 'interview-questions'));
      for (const key of Object.keys(internalFields)) {
        assert.equal(guestDoc.content[key], undefined, `guest must not receive ${key}`);
        assert.equal(Object.hasOwn(guestDoc.content, key), false);
      }
      assert.equal(guestDoc.hostContext, undefined);
      assert.equal(guestDoc.emailDelivery, undefined);
      assert.equal(guestDoc.accessCode, undefined);
      assert.equal(guestDoc.shareUrl, undefined);
      assert.equal(guestDoc.emailDraft, undefined);
      assert.ok(guestDoc.markdownExport.includes('SHARED-Q1: How do you design feature stores?'));
      assert.doesNotMatch(guestDoc.markdownExport, /PRIVATE-/);
    }

    for (const format of ['markdown', 'json', 'txt'] as const) {
      const guestExport = await anonReq('GET', `/api/sponsor-docs/${doc.id}/export`, {
        codeHeader: doc.accessCode,
        query: { format },
      });
      assert.equal(guestExport.statusCode, 200, guestExport.body);
      const exportedText = format === 'json' ? JSON.parse(guestExport.body).markdown : guestExport.body;
      assert.ok(exportedText.includes('Feature stores, latency budgets'));
      assert.ok(exportedText.includes('SHARED-Q1: How do you design feature stores?'));
      for (const value of Object.values(internalFields)) {
        assert.ok(!exportedText.includes(value), `${format} export leaked ${value}`);
      }
    }

    const { fromBuffer } = await import('yauzl');
    const guestDocx = await anonReq('GET', `/api/sponsor-docs/${doc.id}/export`, {
      codeHeader: doc.accessCode,
      query: { format: 'docx' },
    });
    assert.equal(guestDocx.statusCode, 200, guestDocx.body);
    const docxXml = await new Promise<string>((resolve, reject) =>
      fromBuffer(Buffer.from(guestDocx.body, 'base64'), { lazyEntries: true }, (error, zip) => {
        if (error || !zip) return reject(error);
        zip.on('error', reject);
        zip.on('entry', (entry) => {
          if (entry.fileName !== 'word/document.xml') return zip.readEntry();
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) return reject(streamError);
            const chunks: Buffer[] = [];
            stream.on('data', (chunk) => chunks.push(chunk));
            stream.on('error', reject);
            stream.on('end', () => {
              zip.close();
              resolve(Buffer.concat(chunks).toString('utf8'));
            });
          });
        });
        zip.readEntry();
      }),
    );
    assert.ok(docxXml.includes('Feature stores, latency budgets'));
    assert.ok(docxXml.includes('SHARED-Q1: How do you design feature stores?'));
    for (const value of Object.values(internalFields)) {
      assert.ok(!docxXml.includes(value), `docx export leaked ${value}`);
    }

    const guestPut = await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      body: {
        content: {
          currentFocus: 'GUEST-UPDATE',
          introScript: 'HIJACK',
          closingScript: 'HIJACK',
          hostNotes: 'HIJACK',
          sourceLinks: 'HIJACK',
        },
      },
    });
    assert.equal(guestPut.statusCode, 200, guestPut.body);
    const guestPutDoc = JSON.parse(guestPut.body).doc;
    assert.equal(guestPutDoc.content.currentFocus, 'GUEST-UPDATE');
    assert.equal(guestPutDoc.content.interviewQuestions, 'SHARED-Q1: How do you design feature stores?');
    assert.equal(guestPutDoc.emailDelivery, undefined);
    assert.equal(guestPutDoc.hostContext, undefined);
    for (const key of Object.keys(internalFields)) {
      assert.equal(guestPutDoc.content[key], undefined);
    }

    const storedAfterGuestPut = await getSponsorDoc(client, doc.id);
    for (const [key, value] of Object.entries(internalFields)) {
      assert.equal(storedAfterGuestPut?.content[key], value, `guest PUT overwrote ${key}`);
    }

    // Staff edits to interviewQuestions show up in the guest API response
    const staffEditRes = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      content: { interviewQuestions: 'SHARED-Q1-UPDATED\nSHARED-Q2-ADDED' },
    });
    assert.equal(staffEditRes.statusCode, 200, staffEditRes.body);
    const guestAfterStaffEdit = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
    });
    assert.equal(guestAfterStaffEdit.statusCode, 200, guestAfterStaffEdit.body);
    assert.equal(
      JSON.parse(guestAfterStaffEdit.body).doc.content.interviewQuestions,
      'SHARED-Q1-UPDATED\nSHARED-Q2-ADDED',
    );

    const staffRes = await staffReq('GET', `/api/sponsor-docs/${doc.id}`);
    assert.equal(staffRes.statusCode, 200, staffRes.body);
    const staffDoc = JSON.parse(staffRes.body).doc;
    assert.equal(staffDoc.viewerRole, 'staff');
    assert.equal(staffDoc.templateDefinition.sections.length, 10);
    const staffInternalSections = staffDoc.templateDefinition.sections.filter(
      (s: { tab?: string; internal?: boolean }) => s.tab === 'internal' && s.internal === true,
    );
    assert.equal(staffInternalSections.length, 3);
    assert.equal(staffDoc.content.currentFocus, 'GUEST-UPDATE');
    assert.equal(staffDoc.content.interviewQuestions, 'SHARED-Q1-UPDATED\nSHARED-Q2-ADDED');
    for (const [key, value] of Object.entries(internalFields)) {
      assert.equal(staffDoc.content[key], value);
      assert.ok(staffDoc.markdownExport.includes(value), `staff markdownExport missing ${key}`);
    }
    assert.deepEqual(staffDoc.hostContext, {
      cardId: card.id,
      sponsored: true,
      qna,
    });
    assert.equal(staffDoc.emailDelivery?.state, 'sent');
  });

  it('rejects switching a webinar form to the workshop type: documents stay inside the card format', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Webinar] Synthetic switch', people: ['Test Speaker'] });
    const hold = buildHold({ title: 'Synthetic switch', topic: 'Synthetic topic', date: '2030-12-02', window: 'midday', cardId: card.id }, 'test');
    await putCalendarHold(client, hold);
    const { doc } = JSON.parse((await staffReq('POST', '/api/sponsor-docs', { cardId: card.id })).body);
    await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, { content: { talkTitle: 'Kept', bio: 'Bio. https://x.test/me' } });
    const switched = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, { template: 'workshop', content: { bio: 'Bio.', twitterUrl: 'https://x.test/me' } });
    assert.equal(switched.statusCode, 422, switched.body);
    assert.equal(JSON.parse(switched.body).code, 'doc_template_format_mismatch');
    // The rejected switch leaves the document, its content and the card link untouched.
    const unchanged = (await getSponsorDoc(client, doc.id))!;
    assert.equal(unchanged.template, 'webinar');
    assert.equal(unchanged.content.talkTitle, 'Kept');
    const reloaded = JSON.parse((await staffReq('GET', `/api/cards/${card.id}`)).body).card;
    assert.ok(reloaded.cardLinks.some((link: { url: string }) => link.url.includes('/webinar-docs/')));
    assert.ok(!reloaded.cardLinks.some((link: { url: string }) => link.url.includes('/workshop-docs/')));
    const lossy = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, { template: 'podcast' });
    assert.equal(lossy.statusCode, 422, lossy.body);
    assert.equal((await getSponsorDoc(client, doc.id))?.template, 'webinar');
  });

  it('repairs a stale Card link when retrying an already persisted type switch', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Webinar] Retry switch' });
    const { doc } = JSON.parse((await staffReq('POST', '/api/sponsor-docs', { cardId: card.id })).body);
    // Reproduce interruption between the document save and the Card relink.
    await updateSponsorDoc(client, doc.id, { template: 'workshop', actorKind: 'staff' });
    const response = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, { template: 'workshop' });
    assert.equal(response.statusCode, 200, response.body);
    const next = JSON.parse(response.body).doc;
    const reloaded = JSON.parse((await staffReq('GET', `/api/cards/${card.id}`)).body).card;
    assert.ok(reloaded.cardLinks.some((link: { name: string; url: string }) => link.name === 'Workshop document' && link.url === next.docUrl));
    assert.ok(!reloaded.cardLinks.some((link: { url: string }) => link.url.includes('/webinar-docs/')));
  });

  it('uses the card kind when its description mentions another event format', async () => {
    for (const [kind, other] of [['podcast', 'webinar'], ['webinar', 'podcast']]) {
      const card = await createCard(client, {
        ...templateLink(), title: `[${kind}] Synthetic event`, description: `Follow up after the ${other}.`,
      });
      const response = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(JSON.parse(response.body).doc.template, kind);
    }
  });

  it('copies every template to a new draft and exports real DOCX and Markdown', async () => {
    function cardTitle(templateKey: string, role: 'source' | 'target'): string {
      if (templateKey === 'webinar') return `[Webinar] Copy ${role}`;
      if (templateKey === 'workshop') return `[Workshop] Copy ${role}`;
      if (templateKey.startsWith('podcast')) return `[Podcast] Copy ${role}`;
      return `Copy ${role} ${templateKey}`;
    }
    const templates = JSON.parse((await staffReq('GET', '/api/sponsor-docs/templates')).body).templates;
    let lastTargetCardId: string | null = null;
    for (const template of templates) {
      const srcCard = await createCard(client, { ...templateLink(), title: cardTitle(template.key, 'source') });
      const tgtCard = await createCard(client, { ...templateLink(), title: cardTitle(template.key, 'target') });
      if (template.key.startsWith('podcast')) {
        for (const card of [srcCard, tgtCard]) {
          await createPodcastEpisode(client, { title: 'Confirmed', guests: [], status: 'booked', recordingDate: '2026-12-01', cardId: card.id });
        }
      }
      lastTargetCardId = tgtCard.id;
      const fields = [...(template.fields || []), ...(template.sections || []).flatMap((section: { fields?: { key: string; type?: string; derived?: boolean }[] }) => section.fields || [])];
      const field = fields.find((value: { type?: string; derived?: boolean }) => !value.derived && !['url', 'radio', 'select'].includes(value.type || '')) || fields[0];
      const original = await staffReq('POST', '/api/sponsor-docs', { cardId: srcCard.id, template: template.key, title: `Copy ${template.key}`, content: { [field.key]: 'Authored text' } });
      assert.equal(original.statusCode, 201, original.body);
      const source = JSON.parse(original.body).doc;
      const copied = await staffReq('POST', '/api/sponsor-docs', { cardId: tgtCard.id, from: source.id });
      assert.equal(copied.statusCode, 201, copied.body);
      const copy = JSON.parse(copied.body).doc;
      assert.notEqual(copy.id, source.id);
      assert.notEqual(copy.accessCode, source.accessCode);
      assert.equal(copy.cardId, tgtCard.id);
      assert.equal(copy.template, template.key);
      assert.equal(copy.content[field.key], 'Authored text');
      assert.equal(copy.status, 'draft');
      assert.equal(copy.version, 1);
      assert.equal(copy.submittedAt, null);
      const markdown = await staffReq('GET', `/api/sponsor-docs/${copy.id}/export`, undefined, { format: 'md' });
      assert.equal(markdown.statusCode, 200);
      assert.ok(markdown.body.includes(copy.title));
      assert.equal(markdown.headers?.['Content-Type'], 'text/markdown; charset=utf-8');
      const txt = await staffReq('GET', `/api/sponsor-docs/${copy.id}/export`, undefined, { format: 'txt' });
      assert.equal(txt.statusCode, 200);
      assert.equal(txt.headers?.['Content-Type'], 'text/plain; charset=utf-8');
      assert.equal(txt.body, markdown.body);
      const docx = await staffReq('GET', `/api/sponsor-docs/${copy.id}/export`, undefined, { format: 'docx' });
      assert.equal(docx.statusCode, 200);
      assert.equal(docx.isBase64Encoded, true);
      assert.equal(Buffer.from(docx.body, 'base64').subarray(0, 2).toString(), 'PK');
      assert.match(docx.headers?.['Content-Type'] || '', /wordprocessingml/);
    }
    const missing = await staffReq('POST', '/api/sponsor-docs', { cardId: lastTargetCardId, from: 'missing-doc' });
    assert.equal(missing.statusCode, 404);
    const badFormat = await staffReq('GET', `/api/sponsor-docs/${JSON.parse((await staffReq('GET', '/api/sponsor-docs', undefined, { cardId: lastTargetCardId })).body).docs[0].id}/export`, undefined, { format: 'pdf' });
    assert.equal(badFormat.statusCode, 400);
  });

  it('keeps workshop internal content out of external DOCX exports and denies copying anonymously', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Workshop] Export test' });
    const response = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, content: { prepNotes: 'PRIVATE-PREP', partnerQuestions: 'PRIVATE-QUESTIONS', talkTitle: 'Public title' } });
    const doc = JSON.parse(response.body).doc;
    const { fromBuffer } = await import('yauzl');
    const exported = await anonReq('GET', `/api/sponsor-docs/${doc.id}/export`, { codeHeader: doc.accessCode, query: { format: 'docx' } });
    assert.equal(exported.statusCode, 200, exported.body);
    const text = await new Promise<string>((resolve, reject) => fromBuffer(Buffer.from(exported.body, 'base64'), { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      zip.on('error', reject);
      zip.on('entry', entry => {
        if (entry.fileName !== 'word/document.xml') return zip.readEntry();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError);
          const chunks: Buffer[] = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => { zip.close(); resolve(Buffer.concat(chunks).toString('utf8')); });
        });
      });
      zip.readEntry();
    }));
    assert.ok(text.includes('Public title'));
    assert.ok(!text.includes('PRIVATE-PREP'));
    assert.ok(!text.includes('PRIVATE-QUESTIONS'));
    const skipAuth = process.env.SKIP_AUTH;
    try {
      process.env.SKIP_AUTH = 'false';
      const denied = await anonReq('POST', '/api/sponsor-docs', { codeHeader: doc.accessCode, body: { cardId: card.id, from: doc.id } });
      assert.ok([401, 403].includes(denied.statusCode), denied.body);
    } finally {
      if (skipAuth === undefined) delete process.env.SKIP_AUTH;
      else process.env.SKIP_AUTH = skipAuth;
    }
  });

  it('checks guest codes and rate limits before resolving a broken event relationship', async () => {
    const card = await createCard(client, { ...templateLink(), title: 'Synthetic event' });
    const created = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, template: 'podcast' });
    assert.strictEqual(created.statusCode, 201);
    const { doc } = JSON.parse(created.body);
    const stored = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: sponsorDocKey(doc.id) }))).Item!;
    await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { ...stored, cardId: 'missing-synthetic-card' } }));
    for (let attempt = 0; attempt < 4; attempt++) {
      const denied = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, { codeHeader: 'WRONG-TEST-CODE', ip: '203.0.113.55' });
      assert.strictEqual(denied.statusCode, 403, 'bad event links must not bypass authentication');
    }
    const limited = await anonReq('GET', `/api/sponsor-docs/${doc.id}`, { codeHeader: 'WRONG-TEST-CODE', ip: '203.0.113.55' });
    assert.strictEqual(limited.statusCode, 429);
  });

  it('staff, guest, list and export views resolve the current event without document updates', async () => {
    const card = await createCard(client, { ...templateLink(), title: 'Synthetic event', anchorDate: '2030-01-01' });
    let hold = buildHold({ title: 'Synthetic event', topic: 'Synthetic topic', date: '2030-01-01', cardId: card.id, window: 'midday' }, 'test');
    await putCalendarHold(client, hold);
    const created = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, template: 'podcast' });
    assert.strictEqual(created.statusCode, 201);
    const original = JSON.parse(created.body).doc;
    const moved = buildHold({ title: hold.title, topic: hold.topic, date: '2030-12-03', cardId: card.id, window: 'midday' }, 'test');
    hold = { ...moved, id: hold.id, version: hold.version + 1 }; await putCalendarHold(client, hold);
    const staff = JSON.parse((await staffReq('GET', `/api/sponsor-docs/${original.id}`)).body).doc;
    const guest = JSON.parse((await anonReq('GET', `/api/sponsor-docs/${original.id}`, { codeHeader: original.accessCode })).body).doc;
    const listing = JSON.parse((await staffReq('GET', '/api/sponsor-docs', undefined, { cardId: card.id })).body).docs;
    const exported = await anonReq('GET', `/api/sponsor-docs/${original.id}/export`, { codeHeader: original.accessCode, query: { format: 'markdown' } });
    for (const live of [staff, guest, listing[0]]) {
      assert.strictEqual(live.eventMetadata.date, '2030-12-03');
      assert.strictEqual(live.eventMetadata.state, 'tentative');
      assert.strictEqual(live.version, original.version);
      assert.strictEqual(live.updatedAt, original.updatedAt);
    }
    assert.ok(guest.content.proposedSlotLabel.includes('3 Dec 2030 12:30'));
    assert.strictEqual(exported.statusCode, 200);
    assert.ok(exported.body.includes('3 Dec 2030 12:30'));
    assert.ok(!Object.hasOwn(guest, 'accessCode'));
  });

  it('appends access code to podcast calendar invite URLs and supports card sponsored flag', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Podcast] Invite Code Test', people: ['Ada'] });
    const createRes = await staffReq('POST', '/api/sponsor-docs', { cardId: card.id, template: 'podcast' });
    assert.equal(createRes.statusCode, 201);
    const { doc, card: updatedCard } = JSON.parse(createRes.body);
    const { resolveGuestDocumentUrlWithCode } = await import('../src/calendar/cardInvite');
    const resolved = await resolveGuestDocumentUrlWithCode(client, `https://ops.dtcdev.click/podcast-docs/${doc.id}`);
    assert.equal(resolved, `https://ops.dtcdev.click/podcast-docs/${doc.id}?code=${encodeURIComponent(doc.accessCode)}`);

    const { handleCardRoutes } = await import('../src/routes/cards');
    const rawBody = JSON.stringify({ expectedVersion: updatedCard.version, sponsored: true });
    const patchRes = await handleCardRoutes(
      `/api/cards/${card.id}`,
      'PUT',
      rawBody,
      { httpMethod: 'PUT', path: `/api/cards/${card.id}`, headers: { 'x-user-id': 'test-admin' }, body: rawBody } as any,
      client,
    );
    assert.ok(patchRes && patchRes.statusCode === 200, patchRes?.body);
    assert.equal(JSON.parse(patchRes!.body).card.sponsored, true);
  });

  it('records revision history on both share-link and staff edits and exposes history/diff endpoints', async () => {
    const card = await createCard(client, { ...templateLink(), title: 'Newsletter #304 Revision Test' });
    const createRes = await staffReq('POST', '/api/sponsor-docs', {
      cardId: card.id,
      template: 'newsletter-main',
      sponsorName: 'Acme Corp',
      publicationDate: '2026-11-30',
      autoSendEmail: false,
    });
    assert.strictEqual(createRes.statusCode, 201);
    const { doc } = JSON.parse(createRes.body);

    const emptyHistory = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history`);
    assert.strictEqual(emptyHistory.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(emptyHistory.body).revisions, []);

    const missingLatest = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history/latest`);
    assert.strictEqual(missingLatest.statusCode, 404);

    // 1. Share-link (sponsor) edit
    const sponsorPut = await anonReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      codeHeader: doc.accessCode,
      body: {
        content: {
          title: 'Sponsor Draft Headline',
          intro: 'Line one\nLine two',
          ctaText: 'Try Acme',
          ctaUrl: 'https://acme.example.com',
        },
        status: 'submitted',
      },
    });
    assert.strictEqual(sponsorPut.statusCode, 200, sponsorPut.body);

    // 2. Staff/API edit (e.g. Alexey's correction)
    const staffPut = await staffReq('PUT', `/api/sponsor-docs/${doc.id}`, {
      content: {
        title: 'Edited Headline by Staff',
        intro: 'Line one\nLine two corrected',
      },
    });
    assert.strictEqual(staffPut.statusCode, 200, staffPut.body);

    // History lists revisions newest-first
    const historyRes = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history`);
    assert.strictEqual(historyRes.statusCode, 200);
    const historyBody = JSON.parse(historyRes.body);
    assert.strictEqual(historyBody.revisions.length, 2);
    assert.strictEqual(historyBody.revisions[0].revision, 2);
    assert.strictEqual(historyBody.revisions[0].actorKind, 'staff');
    assert.strictEqual(historyBody.revisions[0].actorUserId, staffUserId);
    assert.strictEqual(historyBody.revisions[0].actorName, 'Valeriia Staff');
    assert.deepStrictEqual(historyBody.revisions[0].changedFields.sort(), ['intro', 'title']);

    assert.strictEqual(historyBody.revisions[1].revision, 1);
    assert.strictEqual(historyBody.revisions[1].actorKind, 'sponsor');
    assert.strictEqual(historyBody.revisions[1].actorName, 'Sponsor');
    assert.strictEqual(historyBody.revisions[1].beforeStatus, 'draft');
    assert.strictEqual(historyBody.revisions[1].afterStatus, 'submitted');

    // Single revision diff (explicit rev 1 & latest)
    const rev1Res = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history/1`);
    assert.strictEqual(rev1Res.statusCode, 200);
    const rev1 = JSON.parse(rev1Res.body).revision;
    assert.strictEqual(rev1.before.status, 'draft');
    assert.strictEqual(rev1.after.status, 'submitted');
    assert.strictEqual(rev1.before.content.title, '');
    assert.strictEqual(rev1.after.content.title, 'Sponsor Draft Headline');

    const latestRes = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history/latest`);
    assert.strictEqual(latestRes.statusCode, 200);
    const latest = JSON.parse(latestRes.body).revision;
    assert.strictEqual(latest.revision, 2);
    assert.strictEqual(latest.before.content.title, 'Sponsor Draft Headline');
    assert.strictEqual(latest.after.content.title, 'Edited Headline by Staff');
    assert.strictEqual(latest.before.content.intro, 'Line one\nLine two');
    assert.strictEqual(latest.after.content.intro, 'Line one\nLine two corrected');

    // Anonymous access to history/diff is never allowed
    const { isAnonymousSponsorDocRequest } = await import('../src/routes/sponsorDocs');
    assert.strictEqual(isAnonymousSponsorDocRequest('GET', `/api/sponsor-docs/${doc.id}/history`), false);
    assert.strictEqual(isAnonymousSponsorDocRequest('GET', `/api/sponsor-docs/${doc.id}/history/1`), false);

    // Invalid / missing revisions fail loudly
    const badRev = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history/0`);
    assert.strictEqual(badRev.statusCode, 400);
    const missingRev = await staffReq('GET', `/api/sponsor-docs/${doc.id}/history/99`);
    assert.strictEqual(missingRev.statusCode, 404);
    const missingDoc = await staffReq('GET', '/api/sponsor-docs/sdoc-does-not-exist/history');
    assert.strictEqual(missingDoc.statusCode, 404);
  });

  it('saves submitted podcast guest details and preserves oversized revision snapshots', async () => {
    const card = await createCard(client, { ...templateLink(), title: '[Podcast] Synthetic guest' });
    const created = await staffReq('POST', '/api/sponsor-docs', {
      cardId: card.id, template: 'podcast', autoSendEmail: false,
      content: { guestName: 'Jordan Example' },
    });
    assert.equal(created.statusCode, 201);
    const { doc } = JSON.parse(created.body);
    const key = sponsorDocKey(doc.id);
    const { Item } = await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: key }));
    assert.ok(Item);
    // Historical records can still hold an inline portrait. One fits in a row while two do not.
    const photoUrl = `data:image/jpeg;base64,${'ABCD'.repeat(60_000)}`;
    await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: {
      ...Item, status: 'submitted', content: { ...Item.content, photoUrl },
    } }));
    const path = `/api/sponsor-docs/${doc.id}`;
    const body = { content: { guestRole: 'Research engineer', guestCompany: 'Example Lab' } };

    const saved = await staffReq('PUT', path, body);
    assert.equal(saved.statusCode, 200);
    assert.equal(JSON.parse(saved.body).doc.content.guestRole, 'Research engineer');

    const history = await staffReq('GET', `${path}/history`);
    assert.equal(history.statusCode, 200);
    assert.deepEqual(JSON.parse(history.body).revisions[0].changedFields, ['guestRole', 'guestCompany']);
    for (const target of ['latest', '1']) {
      const diff = await staffReq('GET', `${path}/history/${target}`);
      assert.equal(diff.statusCode, 200);
      const { revision } = JSON.parse(diff.body);
      assert.ok(revision.before.content.photoUrl === photoUrl);
      assert.ok(revision.after.content.photoUrl === photoUrl);
      assert.equal(revision.after.content.guestCompany, 'Example Lab');
    }

    process.env.LOCAL_TRANSACTION_TEST_FAIL_AFTER = '3';
    try {
      const failed = await staffReq('PUT', path, { content: { guestRole: 'Another role' } });
      assert.equal(failed.statusCode, 500);
    } finally {
      delete process.env.LOCAL_TRANSACTION_TEST_FAIL_AFTER;
    }
    const readback = await getSponsorDoc(client, doc.id);
    assert.equal(readback?.content.guestRole, 'Research engineer');
    assert.equal(readback?.version, JSON.parse(saved.body).doc.version);
    const retried = await staffReq('PUT', path, { content: { guestRole: 'Another role' } });
    assert.equal(retried.statusCode, 200);
    const afterRetry = await staffReq('GET', `${path}/history`);
    assert.equal(afterRetry.statusCode, 200);
    assert.deepEqual(JSON.parse(afterRetry.body).revisions.map((revision: { revision: number }) => revision.revision), [2, 1]);
  });

});
