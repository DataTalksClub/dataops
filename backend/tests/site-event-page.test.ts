import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { cardEventLinksError, dtcEventPageUrlFromText, eventLinkForCard, eventPageUrlError } from '../src/calendar/eventLinks';
import { HOLD_ORGANIZER } from '../src/calendar/holdGoogleSync';
import { getClient } from '../src/db/client';
import { createCard, getCardConsistent } from '../src/db/cards';
import { buildNewsletterIssue, createNewsletterIssue } from '../src/db/newsletterIssues';
import { createTemplate } from '../src/db/templates';
import { createUser } from '../src/db/users';
import { handler } from '../src/handler';
import { loadNewsletterEvents, type EventsCheck } from '../src/newsletter/eventsList';
import { setCalendarHoldGoogleDepsForTests } from '../src/routes/calendarHolds';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { templateLink } from './helpers/cardTemplate';
import { holdGoogleProvider } from './helpers/hold-google';
import { humanBearer } from './helpers/human-bearer';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';

/**
 * New events register on the DTC site: a webinar Card's Event page
 * (`dtc events create`'s public_url) is the link its public DTC events entry,
 * its silent copies and the newsletter Upcoming Events block use. A legacy Card
 * already published on Luma keeps its Luma link as the fallback; no Card gains
 * a new Luma link.
 */

const EVENT_PAGE = 'https://datatalks.club/events/468/database-ci-cd';
const LEGACY_PROD_EVENT_PAGE = 'https://prod.datatalks.club/events/468/database-ci-cd';
const LEGACY_LUMA = 'https://luma.com/legacy-webinar';
const STREAM = 'https://www.youtube.com/datatalksclub';

async function invoke(method: string, path: string, body?: unknown, queryStringParameters = {}, headers?: Record<string, string>) {
  const res = await handler({ httpMethod: method, path, body: body === undefined ? null : JSON.stringify(body), queryStringParameters, headers }, {});
  return { code: res.statusCode, data: JSON.parse(res.body), raw: res.body };
}

describe('Event page link rules', () => {
  it('accepts only the DTC site public_url form, canonically', () => {
    assert.equal(dtcEventPageUrlFromText(EVENT_PAGE), EVENT_PAGE);
    assert.equal(dtcEventPageUrlFromText(`${EVENT_PAGE}/`), EVENT_PAGE);
    assert.equal(dtcEventPageUrlFromText(`${EVENT_PAGE}?utm_source=newsletter`), EVENT_PAGE);
    assert.equal(dtcEventPageUrlFromText(LEGACY_PROD_EVENT_PAGE), EVENT_PAGE, 'a pre-cutover link reads as its datatalks.club URL');
    assert.equal(dtcEventPageUrlFromText(`${LEGACY_PROD_EVENT_PAGE}/`), EVENT_PAGE);
    for (const url of [
      'http://datatalks.club/events/468/database-ci-cd',
      'https://datatalks.club.example.test/events/468/database-ci-cd',
      'https://datatalks.club/events/database-ci-cd.html',
      'http://prod.datatalks.club/events/468/database-ci-cd',
      'https://datatalks.club/events.html',
      'https://datatalks.club/events/468',
      'https://datatalks.club/events/0/x',
      'https://datatalks.club/events/468/database-ci-cd/register',
      'https://datatalks.club/events/468/database-ci-cd#qna',
      LEGACY_LUMA,
      '',
    ]) assert.equal(dtcEventPageUrlFromText(url), null, url);
    assert.match(eventPageUrlError(LEGACY_LUMA)!, /not Luma/);
    assert.equal(eventPageUrlError(EVENT_PAGE), null);
    assert.equal(eventPageUrlError(LEGACY_PROD_EVENT_PAGE), null);
  });

  it('prefers the Event page and falls back only to a Luma link already on the Card', () => {
    assert.deepEqual(eventLinkForCard({ cardLinks: [{ name: 'Luma', url: LEGACY_LUMA }, { name: 'Event page', url: EVENT_PAGE }] }), { url: EVENT_PAGE, source: 'event-page' });
    assert.deepEqual(eventLinkForCard({ cardLinks: [{ name: 'Luma', url: LEGACY_LUMA }, { name: 'Event page', url: '' }] }), { url: LEGACY_LUMA, source: 'luma' });
    assert.equal(eventLinkForCard({ cardLinks: [{ name: 'Event page', url: '' }] }), null);
    const legacy = { cardLinks: [{ name: 'Luma', url: LEGACY_LUMA }] };
    assert.equal(cardEventLinksError({ cardLinks: legacy.cardLinks }, legacy), null, 'a legacy Card keeps its Luma link');
    assert.match(cardEventLinksError({ cardLinks: [{ name: 'Luma', url: 'https://lu.ma/new' }] }, { cardLinks: [] })!, /register on the DTC site, not Luma/);
  });
});

describe('site-only webinar and legacy Luma Cards through the product entry points', () => {
  let db: DynamoDBDocumentClient;
  let checklistFixture: ReturnType<typeof createTaskChecklistFixture>;
  let template: Awaited<ReturnType<typeof createTemplate>>;
  before(async () => {
    checklistFixture = createTaskChecklistFixture();
    configureTaskChecklistStore(checklistFixture.store);
    db = await getClient(await startLocal());
    await createTables(db);
    template = await createTemplate(db, {
      name: 'Webinar', type: 'webinar', origin: 'git', triggerType: 'manual',
      cardLinkDefinitions: [{ name: 'Event page' }], taskDefinitions: [],
    } as any);
  });
  after(async () => {
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklistFixture.cleanup();
    await stopLocal();
  });

  function google() {
    const provider = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ fetchImpl: provider.fetchImpl, credential: 'test', connectionId: 'orin' });
    return provider;
  }
  const publicEvents = (provider: ReturnType<typeof holdGoogleProvider>) => [...(provider.events.get(PUBLIC_DTC_EVENTS_CALENDAR)?.values() || [])];
  const link = async (cardId: string, cardLinks: unknown[]) => {
    const card = (await getCardConsistent(db, cardId))!;
    return invoke('PUT', `/api/cards/${cardId}`, { cardLinks, expectedVersion: card.version });
  };
  const time = (cardId: string, at: string) => invoke('POST', `/api/cards/${cardId}/time`, { at, duration: 60, tz: 'Europe/Berlin' });

  it('a new site-only webinar takes only its DTC Event page, which drives the calendar entries and the newsletter', async () => {
    const provider = google();
    const refusedCreate = await invoke('POST', '/api/cards', {
      templateId: template.id, title: 'Webinar with a Luma link', anchorDate: '2026-12-16',
      cardLinks: [{ name: 'Luma', url: 'https://luma.com/never-published' }],
    });
    assert.equal(refusedCreate.code, 400, refusedCreate.raw);
    assert.equal(refusedCreate.data.code, 'event_link_unsupported');

    const created = await invoke('POST', '/api/cards', { templateId: template.id, title: 'Database CI/CD', anchorDate: '2026-12-16', description: 'Ship schema changes safely' });
    assert.equal(created.code, 201, created.raw);
    const cardId = created.data.card.id;
    assert.deepEqual(created.data.card.cardLinks, [{ name: 'Event page', url: '' }]);

    for (const url of ['https://luma.com/database-ci-cd', 'https://datatalks.club.example.test/events/468/database-ci-cd', 'https://datatalks.club/events.html']) {
      const refused = await link(cardId, [{ name: 'Event page', url }]);
      assert.equal(refused.code, 400, `${url}: ${refused.raw}`);
      assert.equal(refused.data.code, 'event_link_unsupported');
    }
    const luma = await link(cardId, [{ name: 'Event page', url: '' }, { name: 'Luma', url: 'https://luma.com/database-ci-cd' }]);
    assert.equal(luma.code, 400, 'a site-only Card never gains a Luma link');
    const saved = await link(cardId, [{ name: 'Event page', url: EVENT_PAGE }]);
    assert.equal(saved.code, 200, saved.raw);

    const timed = await time(cardId, '2026-12-16 17:00');
    assert.equal(timed.code, 200, timed.raw);
    const [entry] = publicEvents(provider);
    assert.equal(publicEvents(provider).length, 1);
    assert.equal(entry.description, `Ship schema changes safely\nStream: ${STREAM}\nRegister: ${EVENT_PAGE}`);
    assert.ok(!entry.attendees?.length);
    for (const calendar of [HOLD_ORGANIZER, ...DEFAULT_HOLD_GOOGLE_CALENDARS]) {
      const [copy] = [...(provider.events.get(calendar)?.values() || [])];
      assert.ok(copy, `host invite on ${calendar}`);
      // The host invite carries the event's own Zoom link in location and description.
      assert.match(copy.location, /^https:\/\/zoom\.us\/j\/\d+$/);
      assert.equal(copy.description, `Zoom link: ${copy.location}`);
    }
    assert.ok(!provider.calls.some((call) => /luma/i.test(call.url.hostname) || /luma/i.test(JSON.stringify(call.body || {}))), 'nothing touches Luma');

    const [event] = (await loadNewsletterEvents(db, '2026-12-16', '2026-12-16')).filter((item) => item.key === `card:${cardId}`);
    assert.equal(event.link, EVENT_PAGE);
    assert.equal(event.linkSource, 'event-page');
    assert.equal(event.registrationMissing, false);

    const issue = buildNewsletterIssue({ kind: 'weekly', issueNumber: 901, publicationDate: '2026-12-07', status: 'drafting', slots: { primary: {}, secondary: {} } }, 'site-event-page-test');
    await createNewsletterIssue(db, issue);
    const draftPath = `/api/newsletter-issues/${issue.id}/draft`;
    assert.equal((await invoke('POST', draftPath)).code, 201);
    const fill = await invoke('POST', `${draftPath}/events/fill`, { dryRun: true });
    assert.equal(fill.code, 200, fill.raw);
    assert.match(fill.data.after, new RegExp(`Webinar \\| Database CI/CD \\| ${EVENT_PAGE.replace(/[.]/g, '\\.')}`));
    assert.deepEqual(fill.data.noRegistration, []);
    const check = await invoke('GET', `${draftPath}/events/check`);
    assert.equal(check.code, 200, check.raw);
    assert.deepEqual(check.data.eventsCheck.noRegistration, []);
    assert.equal(check.data.eventsCheck.missing[0].expectedLine.includes(EVENT_PAGE), true);
  });

  it('a legacy Card already published on Luma keeps its Luma link as the fallback until it gets an Event page', async () => {
    const provider = google();
    const legacy = (await createCard(db, {
      ...templateLink(template as any), title: 'Legacy Luma webinar', anchorDate: '2026-12-17', description: 'Published on Luma before the switch',
      cardLinks: [{ name: 'Luma', url: LEGACY_LUMA }],
    }))!;
    const kept = await link(legacy.id, [{ name: 'Luma', url: LEGACY_LUMA }, { name: 'Notes', url: 'https://example.test/notes' }]);
    assert.equal(kept.code, 200, `the historic Luma link is retained: ${kept.raw}`);

    const timed = await time(legacy.id, '2026-12-17 17:00');
    assert.equal(timed.code, 200, timed.raw);
    const [entry] = publicEvents(provider);
    assert.equal(entry.description, `Published on Luma before the switch\nStream: ${STREAM}\nLuma: ${LEGACY_LUMA}`);
    let [event] = (await loadNewsletterEvents(db, '2026-12-17', '2026-12-17')).filter((item) => item.key === `card:${legacy.id}`);
    assert.equal(event.link, LEGACY_LUMA);
    assert.equal(event.linkSource, 'luma');

    // Once the site listing exists, the Event page wins; the Luma record stays on the Card.
    const apexPage = 'https://datatalks.club/events/470/legacy-luma-webinar';
    const both = await link(legacy.id, [{ name: 'Luma', url: LEGACY_LUMA }, { name: 'Event page', url: apexPage }]);
    assert.equal(both.code, 200, both.raw);
    const retimed = await time(legacy.id, '2026-12-17 17:00');
    assert.equal(retimed.code, 200, retimed.raw);
    assert.equal(publicEvents(provider).length, 1, 'the public entry is updated in place');
    assert.ok(publicEvents(provider)[0].description.endsWith(`Register: ${apexPage}`));
    [event] = (await loadNewsletterEvents(db, '2026-12-17', '2026-12-17')).filter((item) => item.key === `card:${legacy.id}`);
    assert.equal(event.linkSource, 'event-page');
    assert.equal(event.link, apexPage);
    assert.ok((await getCardConsistent(db, legacy.id))!.cardLinks!.some((item) => item.url === LEGACY_LUMA), 'historic Luma link retained');
  });

  it('omits a course-only event from Weekly fill and readiness while requiring another public event', async () => {
    const date = '2027-01-13';
    const courseUrl = 'https://datatalks.club/events/101/course-qa';
    const publicUrl = 'https://datatalks.club/events/102/community-qa';
    const course = await createCard(db, {
      ...templateLink(template as any), title: 'Course Q&A', anchorDate: date,
      cardLinks: [{ name: 'Event page', url: courseUrl }],
    });
    const required = await createCard(db, {
      ...templateLink(template as any), title: 'Community Webinar', anchorDate: date,
      cardLinks: [{ name: 'Event page', url: publicUrl }],
    });
    const cardPath = `/api/cards/${course.id}`;
    const reason = 'Course channels only (recorded owner decision)';
    assert.equal((await invoke('PUT', cardPath, { expectedVersion: course.version, weeklyNewsletterExclusionReason: ' ' })).code, 400);
    const saved = await invoke('PUT', cardPath, { expectedVersion: course.version, weeklyNewsletterExclusionReason: reason });
    assert.equal(saved.code, 200, saved.raw);
    assert.equal(saved.data.card.weeklyNewsletterExclusionReason, reason);
    assert.deepEqual(saved.data.card.cardLinks, course.cardLinks);
    assert.equal(saved.data.card.status, 'active');

    const issue = buildNewsletterIssue({ kind: 'weekly', issueNumber: 902, publicationDate: '2027-01-11', status: 'drafting', slots: { primary: {}, secondary: {} } }, 'course-only-events-test');
    await createNewsletterIssue(db, issue);
    const draftPath = `/api/newsletter-issues/${issue.id}/draft`;
    assert.equal((await invoke('POST', draftPath)).code, 201);
    const check = async (): Promise<EventsCheck> => (await invoke('GET', `${draftPath}/events/check`)).data.eventsCheck;
    const incomplete = await check();
    assert.deepEqual(incomplete.excluded.map((event) => [event.eventKey, event.problem]), [[`card:${course.id}`, reason]]);
    assert.deepEqual(incomplete.missing.map((event) => event.eventKey), [`card:${required.id}`]);
    const owner = await createUser(db, { email: 'alexey@datatalks.club', name: 'Newsletter test owner', passwordHash: 'test', role: 'admin' });
    const headers = { authorization: `Bearer ${await humanBearer(db, owner.id)}`, 'x-user-id': owner.id };
    for (const route of ['approve', 'test-send', 'schedule']) {
      const blocked = await invoke('POST', `${draftPath}/${route}`, {}, {}, headers);
      assert.equal(blocked.code, 422, blocked.raw);
      assert.equal(blocked.data.code, 'events_list_incomplete');
    }

    const filled = await invoke('POST', `${draftPath}/events/fill`, {});
    assert.equal(filled.code, 200, filled.raw);
    assert.ok(filled.data.after.includes(publicUrl));
    assert.ok(!filled.data.after.includes(courseUrl));
    assert.equal((await check()).ok, true);

    const cleared = await invoke('PUT', cardPath, { expectedVersion: saved.data.card.version, weeklyNewsletterExclusionReason: null });
    assert.equal(cleared.code, 200, cleared.raw);
    assert.deepEqual((await check()).missing.map((event) => event.eventKey), [`card:${course.id}`]);
  });

  it('a done Task fills the Card\'s Event page slot only with a DTC Event page, never a new Luma link', async () => {
    const provider = google();
    const created = await invoke('POST', '/api/cards', { templateId: template.id, title: 'Task-filled webinar', anchorDate: '2026-12-18', description: 'Filled through its Task' });
    assert.equal(created.code, 201, created.raw);
    const cardId = created.data.card.id;
    const task = async (requiredLinkName: string) => {
      const res = await invoke('POST', '/api/tasks', { description: `Fill ${requiredLinkName}`, date: '2026-12-10', cardId, requiredLinkName });
      assert.equal(res.code, 201, res.raw);
      return res.data;
    };
    const done = (item: { id: string; version: number }, url: string) => invoke('PUT', `/api/tasks/${item.id}`, { expectedVersion: item.version, status: 'done', link: url });

    const eventPageTask = await task('Event page');
    for (const url of ['https://lu.ma/never-published-webinar', 'https://datatalks.club/events.html', 'https://datatalks.club.example.test/events/471/task-filled-webinar']) {
      const refused = await done(eventPageTask, url);
      assert.equal(refused.code, 400, `${url}: ${refused.raw}`);
      assert.equal(refused.data.code, 'event_link_unsupported');
    }
    const lumaTask = await task('Luma');
    const refusedLuma = await done(lumaTask, 'https://luma.com/task-filled-webinar');
    assert.equal(refusedLuma.code, 400, `a Luma Task gives a new Card no Luma link: ${refusedLuma.raw}`);
    assert.equal(refusedLuma.data.code, 'event_link_unsupported');
    let card = (await getCardConsistent(db, cardId))!;
    assert.ok(!card.cardLinks!.some((item) => /lu\.?ma/.test(item.url)), 'no Luma link reached the Card');
    assert.equal((await invoke('GET', `/api/tasks/${eventPageTask.id}`)).data.status, 'todo');

    const page = 'https://prod.datatalks.club/events/471/task-filled-webinar';
    const canonicalPage = 'https://datatalks.club/events/471/task-filled-webinar';
    const accepted = await done(eventPageTask, page);
    assert.equal(accepted.code, 200, accepted.raw);
    card = (await getCardConsistent(db, cardId))!;
    assert.deepEqual(card.cardLinks!.find((item) => item.name === 'Event page'), { name: 'Event page', url: page });
    assert.deepEqual(eventLinkForCard(card), { url: canonicalPage, source: 'event-page' });
    const timed = await time(cardId, '2026-12-18 17:00');
    assert.equal(timed.code, 200, timed.raw);
    const entry = publicEvents(provider).find((item) => item.description.startsWith('Filled through its Task'));
    assert.equal(entry?.description, `Filled through its Task\nStream: ${STREAM}\nRegister: ${canonicalPage}`);
  });

  it('a legacy Luma Card\'s Task may record the Luma link the Card already holds', async () => {
    const legacy = (await createCard(db, {
      ...templateLink(template as any), title: 'Legacy Luma task', anchorDate: '2026-12-19',
      cardLinks: [{ name: 'Luma', url: LEGACY_LUMA }],
    }))!;
    const created = await invoke('POST', '/api/tasks', { description: 'Record Luma', date: '2026-12-10', cardId: legacy.id, requiredLinkName: 'Luma' });
    assert.equal(created.code, 201, created.raw);
    const other = await invoke('PUT', `/api/tasks/${created.data.id}`, { expectedVersion: created.data.version, status: 'done', link: 'https://luma.com/another-event' });
    assert.equal(other.code, 400, `a different Luma link is still new: ${other.raw}`);
    const same = await invoke('PUT', `/api/tasks/${created.data.id}`, { expectedVersion: created.data.version, status: 'done' });
    assert.equal(same.code, 200, `the Task takes the Card's own Luma link: ${same.raw}`);
    assert.equal(same.data.link, LEGACY_LUMA);
    assert.deepEqual((await getCardConsistent(db, legacy.id))!.cardLinks, [{ name: 'Luma', url: LEGACY_LUMA }]);
  });
});
