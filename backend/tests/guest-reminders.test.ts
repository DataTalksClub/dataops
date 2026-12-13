/**
 * The guest reminder automation: every placeholder comes from structured
 * data, each section goes once inside its window through the templated-email
 * path, the Task closes with the Gmail message ID, and any missing fact blocks
 * the send with a note and an alert instead. All people and addresses are
 * synthetic (`example.test`); Gmail, Google Calendar and the DTC site are
 * stubbed.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { createTask, getTaskConsistent, listTasksByCardConsistent, updateTask } from '../src/db/tasks';
import { TABLE_TEMPLATES } from '../src/db/tableNames';
import { createUserWithId } from '../src/db/users';
import { runGuestReminders, findTemplateSection, gmailThreadIdFromLink, type GuestReminderDeps } from '../src/guestReminders/run';
import { occurrenceReminderTaskId, reminderMessageIdHeader, sectionByKey } from '../src/guestReminders/schedule';
import { buildCardTemplateUpdatePlan } from '../src/templates/cardTemplateUpdates';
import { templateCardDefinitionSnapshot, templateTaskDefinitionSnapshot } from '../src/templates/cardTemplateProjection';
import { berlinDateLabel, berlinTimeLabel, guestLocalTimeClause, placeholdersIn } from '../src/guestReminders/values';
import { setSponsorDocEmailDepsForTests } from '../src/sponsorDocs/emailDelivery';
import { setKnowledgeEmailTemplateLoaderForTests } from '../src/sponsorDocs/knowledgeEmailTemplate';
import { templateLink } from './helpers/cardTemplate';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createCrmRecord } from '../src/db/sponsorCrm';
import { resolveSpeakerRecipients } from '../src/guestReminders/speakers';
import type { Card, Task, Template } from '../src/types';
import type { SiteEvent } from '../src/sitePublish/siteClient';

const ORIN = 'orin-user';
const GUEST = 'guest@example.test';
const ZOOM = 'https://us06web.zoom.us/j/81234567890?pwd=abc';
const START = '2026-12-16T16:00:00.000Z';
const END = '2026-12-16T17:00:00.000Z';
const fence = '```';

const WEBINAR: Template = {
  id: 'synthetic-webinar-template',
  name: 'Webinar',
  type: 'webinar',
  version: 1,
  taskDefinitions: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} as Template;

const PODCAST: Template = {
  id: 'synthetic-podcast-template',
  name: 'Podcast',
  type: 'podcast',
  version: 2,
  taskDefinitions: [
    { refId: 'remind-guest-7d', description: 'Remind the guest about the event', offsetDays: -7, phase: 'pre-event-reminders', isMilestone: true },
    { refId: 'remind-guest-1d', description: 'Remind the guest about the event', offsetDays: -1, phase: 'pre-event-reminders', dependsOn: ['remind-guest-7d'], isMilestone: true },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} as Template;

const MARKDOWN = [
  '# Remind a Guest About an Event',
  '',
  '## Subjects',
  '',
  'Use the appropriate subject title for the variant:',
  '',
  '1. Week before',
  'Subject: Your DataTalks.Club <PROGRAM_TYPE> on <EVENT_DATE>',
  '',
  '2. Day before',
  'Subject: Zoom link for your DataTalks.Club <PROGRAM_TYPE> on <EVENT_DATE>',
  '',
  '3. Day before heads-up',
  'Subject: Your DataTalks.Club <PROGRAM_TYPE> tomorrow',
  '',
  '## Template',
  '',
  '### Week before',
  '',
  `${fence}text`,
  'Hi <RECIPIENT_NAME>,',
  '',
  'Looking forward to our <PROGRAM_TYPE>, <EVENT_TITLE>, on <EVENT_DATE> at <EVENT_TIME_BERLIN>. Alexey hosts; it takes about <DURATION_MINUTES> minutes.',
  '',
  'Event page: <EVENT_PAGE_URL>',
  '',
  'Thanks,',
  '<SENDER_NAME>',
  fence,
  '',
  '### Day before: podcast',
  '',
  `${fence}text`,
  'Hi <RECIPIENT_NAME>,',
  '',
  'See you on <EVENT_DATE> at <EVENT_TIME_BERLIN> for our podcast, <EVENT_TITLE>. Your Zoom link: <SPEAKER_ZOOM_URL>',
  '',
  'Please join at <JOIN_TIME_BERLIN>. Duration: <DURATION_MINUTES> minutes. Questions: <QNA_URL> Event page: <EVENT_PAGE_URL>',
  '',
  'Thanks,',
  '<SENDER_NAME>',
  fence,
  '',
  '### Day before: webinar',
  '',
  `${fence}text`,
  'Hi <RECIPIENT_NAME>,',
  '',
  'See you <TIMING>, on <EVENT_DATE> at <EVENT_TIME_BERLIN>. Your Zoom link: <SPEAKER_ZOOM_URL>',
  '',
  'Please join at <JOIN_TIME_BERLIN>. Questions: <QNA_URL>',
  '',
  'Thanks,',
  '<SENDER_NAME>',
  fence,
  '',
  '### Day before heads-up',
  `${fence}text`,
  'Hi <RECIPIENT_NAME>,',
  '',
  'Our <PROGRAM_TYPE> starts tomorrow at <EVENT_TIME_BERLIN>.',
  '',
  'Thanks,',
  '<SENDER_NAME>',
  fence,
  '',
  '### Invite not accepted line',
  `${fence}text`,
  'Could you confirm the event on <EVENT_DATE> at <EVENT_TIME_BERLIN>?',
  fence,
].join('\n');

interface Sent { raw: string; body: Record<string, unknown> }

describe('guest reminder automation', () => {
  let client: DynamoDBDocumentClient;
  let templateStatus = 'active';
  let templateMarkdown = MARKDOWN;
  let sent: Sent[] = [];
  let devAlerts: Parameters<NonNullable<GuestReminderDeps['pageOperator']>>[0][] = [];
  let alertAvailable = true;
  let lookups: string[] = [];
  let gmailLookupAnswer: 'found' | 'not_found' | 'unknown' = 'not_found';
  let invite: Record<string, unknown> | null = null;
  let siteEvent: SiteEvent | null = null;
  let deps: GuestReminderDeps;

  const decoded = (index: number) => sent[index].raw;
  const bodyOf = (raw: string) => raw.split(/\r\n/).filter((line) => /^[A-Za-z0-9+/=]+$/.test(line))
    .map((line) => line).join('');

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, ORIN, { name: 'Orin Test', email: 'orin@datatalks.club', role: 'admin' });
    await client.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${WEBINAR.id}`, SK: `TEMPLATE#${WEBINAR.id}`, ...WEBINAR } }));
    await client.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${PODCAST.id}`, SK: `TEMPLATE#${PODCAST.id}`, ...PODCAST } }));
    setKnowledgeEmailTemplateLoaderForTests(async (id) => ({ id, revision: 'kb-rev-1', markdown: templateMarkdown, status: templateStatus }));
    setSponsorDocEmailDepsForTests({
      brokerUrl: 'https://dapier.example.test',
      credential: 'dp_test',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/agent/token')) {
          return new Response(JSON.stringify({ access_token: 'ya29.test', provider_account_id: 'orin@datatalks.club' }), { status: 200 });
        }
        if (url.endsWith('/messages/send')) {
          const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          sent.push({ raw: Buffer.from(String(body.raw), 'base64url').toString('utf8'), body });
          return new Response(JSON.stringify({ id: `gmail-${sent.length}`, threadId: body.threadId || `thread-${sent.length}` }), { status: 200 });
        }
        if (url.includes('/threads/')) {
          return new Response(JSON.stringify({ messages: [{ payload: { headers: [
            { name: 'Subject', value: 'Guest at DataTalks.Club' },
            { name: 'Message-ID', value: '<first@mail.gmail.com>' },
            { name: 'Cc', value: 'valeriia@datatalks.club' },
          ] } }] }), { status: 200 });
        }
        if (url.includes('/messages?q=')) {
          lookups.push(decodeURIComponent(url));
          if (gmailLookupAnswer === 'unknown') return new Response('{}', { status: 503 });
          return new Response(JSON.stringify({ messages: gmailLookupAnswer === 'found' ? [{ id: 'gmail-earlier', threadId: 'thread-earlier' }] : [] }), { status: 200 });
        }
        throw new Error(`Unexpected email fetch ${url}`);
      }) as typeof fetch,
    });
    deps = {
      siteEvent: async () => siteEvent,
      pageOperator: async (alert) => {
        devAlerts.push(alert);
        return { published: alertAvailable };
      },
      calendar: {
        connectionId: 'google-calendar-orin',
        credential: 'dp_test',
        brokerUrl: 'https://dapier.example.test',
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith('/api/agent/token')) return new Response(JSON.stringify({ access_token: 'ya29.cal' }), { status: 200 });
          if (url.includes('/calendars/orin%40datatalks.club/events/')) {
            return invite ? new Response(JSON.stringify(invite), { status: 200 }) : new Response('{}', { status: 404 });
          }
          throw new Error(`Unexpected calendar fetch ${url}`);
        }) as typeof fetch,
      },
    };
  });

  after(() => {
    setSponsorDocEmailDepsForTests({});
    setKnowledgeEmailTemplateLoaderForTests(null);
    return stopLocal();
  });

  beforeEach(() => {
    templateStatus = 'active';
    templateMarkdown = MARKDOWN;
    sent = [];
    devAlerts = [];
    alertAvailable = true;
    lookups = [];
    gmailLookupAnswer = 'not_found';
    invite = {
      id: 'invite-1', status: 'confirmed', location: ZOOM, organizer: { email: 'orin@datatalks.club' },
      start: { dateTime: '2026-12-16T15:55:00Z' }, attendees: [{ email: GUEST, responseStatus: 'accepted' }, { email: 'alexey@datatalks.club' }],
    };
    siteEvent = {
      id: '11111111-2222-3333-4444-555555555555', public_id: 475, slug: 'live-qa', status: 'upcoming', type: 'webinar',
      title: 'Live Q&A', public_url: 'https://datatalks.club/events/475/live-qa', start_datetime: '2026-12-16T16:00:00+00:00', end_datetime: '2026-12-16T17:00:00+00:00',
      speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }], zoom_join_url: '',
      qna_url: 'https://datatalks.club/events/475/live-qa/qna/', qna_shared: false,
    } as SiteEvent;
  });

  async function eventCard(overrides: Record<string, unknown> = {}): Promise<{ card: Card; week: Task; day: Task }> {
    const card = await createCard(client, {
      ...templateLink(WEBINAR),
      title: 'Live Q&A with Jane',
      anchorDate: '2026-12-16',
      ownerId: ORIN,
      guestEmails: [GUEST],
      cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/475/live-qa' }, { name: 'Q&A', url: 'https://qna.dtcdev.click/r/live-qa' }],
      eventTime: {
        startIso: START, endIso: END, timeZone: 'Europe/Berlin', durationMinutes: 60, eventKey: 'card:x',
        googleEventIds: { 'orin@datatalks.club': 'invite-1' }, sync: 'synced', syncStartedAt: '2026-12-01T00:00:00.000Z',
      },
      ...overrides,
    });
    const week = await createTask(client, { description: 'Week-before guest reminder', date: '2026-12-09', cardId: card.id, templateTaskRef: 'remind-guest-7d', assigneeId: ORIN });
    const day = await createTask(client, { description: 'Day-of guest reminder', date: '2026-12-16', cardId: card.id, templateTaskRef: 'remind-guest-1d', assigneeId: ORIN, dependsOn: [week.id] });
    return { card: (await getCardConsistent(client, card.id))!, week, day };
  }

  const run = (at: string, extra: { dryRun?: boolean; cardId?: string } = {}) => runGuestReminders(client, { now: new Date(at), deps, ...extra });

  it('formats Berlin dates, times and a verified guest time zone', () => {
    assert.equal(berlinDateLabel(START), 'Wednesday, 16 December 2026');
    assert.equal(berlinTimeLabel(START), '17:00 CET');
    assert.equal(berlinTimeLabel('2026-07-01T16:00:00Z'), '18:00 CEST');
    assert.equal(guestLocalTimeClause(START, 'America/New_York'), ' (11:00 your time)');
    assert.equal(guestLocalTimeClause('2026-12-16T20:00:00Z', 'Asia/Tokyo'), ' (05:00 on Thursday, 17 December your time)');
    assert.equal(guestLocalTimeClause(START, 'not a zone'), '');
    assert.equal(guestLocalTimeClause(START, undefined), '');
    assert.deepEqual(placeholdersIn('Hi <A_B>, {{C}} and <A_B>'), ['A_B', 'C']);
    assert.equal(findTemplateSection(MARKDOWN, sectionByKey('day-of').heading('webinar'))?.heading, 'Day before: webinar');
    assert.equal(gmailThreadIdFromLink('https://mail.google.com/mail/u/?authuser=orin%40datatalks.club#sent/1a23590739b17b83'), '1a23590739b17b83');
  });

  it('does nothing before the window, keeps the Task out of the queue, and a dry run shows the exact email', async () => {
    const { card, week } = await eventCard();
    const early = await run('2026-12-01T09:00:00Z', { cardId: card.id });
    assert.deepEqual(early.outcomes.map((o) => o.state), ['scheduled', 'scheduled', 'scheduled']);
    assert.equal((await getTaskConsistent(client, week.id))?.notBeforeAt, '2026-12-09T17:00:00.000Z');

    const preview = await run('2026-12-09T16:30:00Z', { cardId: card.id, dryRun: true });
    const weekPreview = preview.outcomes.find((o) => o.section === 'week-before')!;
    assert.equal(weekPreview.state, 'would-send');
    assert.equal(weekPreview.email?.subject, 'Your DataTalks.Club webinar on Wednesday, 16 December 2026');
    assert.match(weekPreview.email!.body, /^Hi Jane,/);
    assert.match(weekPreview.email!.body, /Thanks,\nOrin$/);
    assert.match(weekPreview.email!.body, /our webinar, Live Q&A, on Wednesday, 16 December 2026 at 17:00 CET\. Alexey hosts; it takes about 60 minutes\./);
    assert.match(weekPreview.email!.body, /Event page: https:\/\/datatalks\.club\/events\/475\/live-qa/);
    assert.doesNotMatch(weekPreview.email!.body, /Subject:/);
    assert.deepEqual(weekPreview.email!.cc, ['alexey@datatalks.club']);
    assert.equal(sent.length, 0, 'a dry run sends nothing');
    assert.equal((await getTaskConsistent(client, week.id))?.status, 'todo');
  });

  it('sends the week reminder, heads-up and Zoom email once, recording separate Gmail IDs', async () => {
    const { card, week, day } = await eventCard();
    const first = await run('2026-12-09T16:05:00Z', { cardId: card.id });
    assert.deepEqual(first.outcomes.map((o) => [o.section, o.state]), [['week-before', 'sent'], ['day-before', 'scheduled'], ['day-of', 'scheduled']]);
    assert.equal(sent.length, 1);
    assert.match(decoded(0), /^To: guest@example\.test\r$/m);
    assert.match(decoded(0), /^Cc: alexey@datatalks\.club\r$/m);
    assert.match(decoded(0), new RegExp(`^Message-ID: ${reminderMessageIdHeader(week.id, 'week-before')}\\r$`, 'm'));
    assert.equal(sent[0].body.threadId, undefined, 'the week-before reminder starts the thread');
    const doneWeek = (await getTaskConsistent(client, week.id))!;
    assert.equal(doneWeek.status, 'done');
    assert.equal(doneWeek.completedBy, 'system:guest-reminders');
    assert.match(doneWeek.comment || '', /Gmail message ID: gmail-1/);
    assert.equal(doneWeek.guestReminder?.threadId, 'thread-1');
    assert.equal((await getCardConsistent(client, card.id))?.eventTime?.zoomUrl, ZOOM, 'the invite link is recorded on the Card');

    await run('2026-12-09T16:20:00Z', { cardId: card.id });
    assert.equal(sent.length, 1, 'never twice');

    const early = await run('2026-12-15T15:59:59Z', { cardId: card.id, dryRun: true });
    const [dayBeforePreview, dayOfPreview] = early.outcomes;
    assert.equal(dayBeforePreview.state, 'scheduled');
    assert.equal(dayBeforePreview.opensAt, '2026-12-15T16:00:00.000Z');
    assert.equal(dayBeforePreview.closesAt, '2026-12-16T13:00:00.000Z');
    assert.equal(dayBeforePreview.email?.subject, 'Your DataTalks.Club webinar tomorrow');
    assert.match(dayBeforePreview.email!.body, /starts tomorrow/);
    assert.doesNotMatch(dayBeforePreview.email!.body, /Zoom|Could you confirm/);
    assert.deepEqual(dayBeforePreview.guestRsvps, [{ email: GUEST, status: 'accepted' }]);
    assert.match(dayOfPreview.email!.body, /See you today/);

    const atDayBefore = '2026-12-15T16:00:00Z';
    const overlapping = await Promise.all([run(atDayBefore, { cardId: card.id }), run(atDayBefore, { cardId: card.id })]);
    assert.equal(overlapping.flatMap((result) => result.outcomes).filter((o) => o.state === 'sent').length, 1);
    await run('2026-12-15T16:15:00Z', { cardId: card.id });
    assert.equal(sent.length, 2);
    const dayBeforeId = occurrenceReminderTaskId(card.id, 'day-before', START);
    assert.equal(dayBeforePreview.taskId, dayBeforeId);
    assert.equal((await getTaskConsistent(client, dayBeforeId))?.guestReminder?.gmailMessageId, 'gmail-2');
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'todo');

    const dayRun = await run('2026-12-16T13:00:00Z', { cardId: card.id });
    assert.deepEqual(dayRun.outcomes.map((o) => [o.section, o.state]), [['day-of', 'sent']]);
    await run('2026-12-16T13:15:00Z', { cardId: card.id });
    assert.equal(sent.length, 3);
    assert.equal(sent[1].body.threadId, undefined, 'the heads-up uses its approved subject in its own thread');
    assert.ok(decoded(1).includes(`Message-ID: ${reminderMessageIdHeader(dayBeforeId, 'day-before')}\r\n`));
    assert.equal(sent[2].body.threadId, 'thread-1');
    assert.ok(decoded(2).includes(`Message-ID: ${reminderMessageIdHeader(day.id, 'day-of')}\r\n`));
    assert.match(decoded(2), /^Cc: alexey@datatalks\.club\r$/m, 'the thread Cc is not inherited');
    assert.match(decoded(2), /^In-Reply-To: <first@mail\.gmail\.com>\r$/m);
    const html = Buffer.from(bodyOf(decoded(2).split('text/html')[1] || ''), 'base64').toString('utf8');
    assert.match(html, /81234567890/, 'the private Zoom link goes to the guest');
    assert.match(html, /16:55 CET/);
    assert.equal((await getTaskConsistent(client, day.id))?.guestReminder?.gmailMessageId, 'gmail-3');
  });

  it('fails closed without the Zoom link: no send, a BLOCKED note, one alert, then sends once the invite is fixed', async () => {
    const { card, week, day } = await eventCard();
    await updateTask(client, week.id, { expectedVersion: week.version, patch: { status: 'done', link: 'https://mail.google.com/mail/u/?authuser=orin%40datatalks.club#sent/1a23590739b17b83' } });
    invite = { ...invite!, location: '' };
    const blocked = await run('2026-12-16T13:05:00Z', { cardId: card.id });
    assert.equal(blocked.outcomes[0].state, 'blocked');
    assert.match(blocked.outcomes[0].blockers!.join('\n'), /<SPEAKER_ZOOM_URL>: the guest calendar invite has no Zoom link/);
    assert.match(blocked.outcomes[0].fields!['speaker Zoom link'], /^missing: the guest calendar invite has no Zoom link/);
    assert.equal(blocked.outcomes[0].fields!['guest name'], 'ok');
    assert.equal(sent.length, 0, 'no email is sent from Orin’s mailbox');
    assert.equal(devAlerts.length, 1);
    assert.equal(devAlerts[0].alarmName, 'dataops-v1-guest-reminder-blocked');
    assert.match(devAlerts[0].reason, /Day-of guest reminder for "Live Q&A with Jane"/);
    assert.match(devAlerts[0].reason, /guest calendar invite has no Zoom link/);
    const open = (await getTaskConsistent(client, day.id))!;
    assert.equal(open.status, 'todo');
    assert.match(open.comment || '', /^BLOCKED, not sent: /);
    assert.equal(open.notBeforeAt, undefined, 'a blocked reminder surfaces in the queue');

    await run('2026-12-16T13:20:00Z', { cardId: card.id });
    assert.equal(devAlerts.length, 1, 'the same blocker is not alerted twice');
    assert.equal((await getTaskConsistent(client, day.id))!.notesLog?.filter((n) => /^BLOCKED/.test(n.text)).length, 1);

    invite = { ...invite!, location: ZOOM };
    const fixed = await run('2026-12-16T13:35:00Z', { cardId: card.id });
    assert.equal(fixed.outcomes[0].state, 'sent');
    assert.equal(sent[0].body.threadId, '1a23590739b17b83', 'a manual week-before send still gives the thread');
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'done');
  });

  it('inserts the RSVP paragraph in the week reminder and heads-up and notifies only Orin once at the heads-up', async () => {
    const { card } = await eventCard();
    const instant = '2026-12-15T16:00:00Z';
    const headsUpId = occurrenceReminderTaskId(card.id, 'day-before', START);
    for (const status of ['needsAction', 'tentative', 'declined']) {
      invite = { ...invite!, location: '', attendees: [{ email: GUEST, responseStatus: status }] };
      const week = await run('2026-12-09T16:00:00Z', { cardId: card.id, dryRun: true });
      assert.match(week.outcomes[0].email!.body, /takes about 60 minutes\.\n\nCould you confirm .*\?\n\nEvent page:/);
      assert.equal(week.outcomes[0].notifyOrin, undefined);
      const headsUp = await run(instant, { cardId: card.id, dryRun: true });
      const outcome = headsUp.outcomes.find((result) => result.section === 'day-before')!;
      assert.equal(outcome.state, 'would-send');
      assert.deepEqual(outcome.guestRsvps, [{ email: GUEST, status }]);
      assert.equal(outcome.notifyOrin, true);
      assert.match(outcome.email!.body, /starts tomorrow at 17:00 CET\.\n\nCould you confirm .*\?\n\nThanks,/);
    }
    assert.equal(sent.length, 0, 'preview does not email the guests or Orin');
    const overlap = await Promise.all([run(instant, { cardId: card.id }), run(instant, { cardId: card.id })]);
    assert.equal(overlap.flatMap(({ outcomes }) => outcomes).filter((o) => o.state === 'sent').length, 1);
    await run('2026-12-15T16:15:00Z', { cardId: card.id });
    assert.equal(sent.length, 2, 'one heads-up and one separate internal notice');
    assert.match(decoded(0), /^To: orin@datatalks\.club\r$/m);
    assert.doesNotMatch(decoded(0), /^Cc:|^To:.*(?:guest@example\.test|alexey@datatalks\.club)/m);
    assert.match(decoded(1), /^To: guest@example\.test\r$/m);
    assert.doesNotMatch(decoded(1), /^Cc:/m);
    const receipt = (await getTaskConsistent(client, headsUpId))!.guestReminder;
    assert.equal(receipt?.rsvpNotice?.gmailMessageId, 'gmail-1');
    assert.equal(receipt?.gmailMessageId, 'gmail-2');
  });

  it('alerts dev when the heads-up section is missing and leaves the Zoom email for its own window', async () => {
    const { card } = await eventCard();
    templateMarkdown = MARKDOWN.replace('### Day before heads-up', '### Unpublished heads-up');
    const missing = await run('2026-12-15T16:00:00Z', { cardId: card.id });
    const headsUp = missing.outcomes.find((o) => o.section === 'day-before')!;
    assert.equal(headsUp.state, 'missed');
    assert.match(headsUp.blockers!.join('\n'), /no "Day before heads-up" section/);
    assert.equal(headsUp.email, undefined);
    assert.equal(sent.length, 0);
    assert.equal(devAlerts.length, 1);
    assert.match(devAlerts[0].reason, /no "Day before heads-up" section/);
    assert.equal((await getTaskConsistent(client, headsUp.taskId))?.status, 'skipped');
    const dayOf = await run('2026-12-16T13:00:00Z', { cardId: card.id });
    assert.equal(dayOf.outcomes.find((o) => o.section === 'day-of')?.state, 'sent');
    assert.equal(sent.length, 1, 'only the 3-hour email contains the Zoom link');
  });

  it('keeps the day-before claim through failed Gmail lookups and never resends a recovered heads-up', async () => {
    const { card, week } = await eventCard();
    await updateTask(client, week.id, { expectedVersion: week.version, patch: { status: 'skipped' } });
    const dayBeforeId = occurrenceReminderTaskId(card.id, 'day-before', START);
    const scheduled = await run('2026-12-15T15:59:00Z', { cardId: card.id, dryRun: true });
    assert.equal(scheduled.outcomes.find((o) => o.section === 'day-before')?.taskId, dayBeforeId);
    assert.equal(await getTaskConsistent(client, dayBeforeId), null, 'preview does not create the Task');
    await run('2026-12-15T15:59:00Z', { cardId: card.id });
    const reminder = (await getTaskConsistent(client, dayBeforeId))!;
    const messageIdHeader = reminderMessageIdHeader(dayBeforeId, 'day-before');
    await updateTask(client, dayBeforeId, {
      expectedVersion: reminder.version,
      patch: { guestReminder: { section: 'day-before', state: 'sending', messageIdHeader, claimedAt: '2026-12-15T16:00:00Z' } },
    });

    const inFlight = await run('2026-12-15T16:01:00Z', { cardId: card.id });
    assert.equal(inFlight.outcomes.find((o) => o.section === 'day-before')?.state, 'busy');
    assert.equal(lookups.length, 0);
    gmailLookupAnswer = 'unknown';
    for (const instant of ['2026-12-15T16:15:00Z', '2026-12-15T16:30:00Z']) {
      const blocked = await run(instant, { cardId: card.id });
      assert.equal(blocked.outcomes.find((o) => o.section === 'day-before')?.state, 'blocked');
      assert.equal((await getTaskConsistent(client, dayBeforeId))?.guestReminder?.state, 'sending');
    }
    assert.equal(sent.length, 0);
    assert.equal(lookups.length, 2);
    assert.ok(lookups.every((lookup) => lookup.includes(messageIdHeader)));

    gmailLookupAnswer = 'found';
    await run('2026-12-15T16:45:00Z', { cardId: card.id });
    assert.equal((await getTaskConsistent(client, dayBeforeId))?.guestReminder?.gmailMessageId, 'gmail-earlier');
    assert.equal(sent.length, 0, 'Gmail already accepted the day-before message');
    await run('2026-12-16T13:00:00Z', { cardId: card.id });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.threadId, undefined, 'without a week-before thread, keep the Zoom subject in a new thread');
  });

  it('pages dev before the send window when the template becomes proposed, then sends when it is active again', async () => {
    const { card, week, day } = await eventCard();
    await updateTask(client, week.id, { expectedVersion: week.version, patch: { status: 'done' } });
    const scheduled = await run('2026-12-13T12:00:00Z', { cardId: card.id });
    assert.equal(scheduled.outcomes[0].state, 'scheduled');
    assert.ok((await getTaskConsistent(client, day.id))?.notBeforeAt);

    templateStatus = 'proposed';
    const preview = await run('2026-12-14T13:05:00Z', { cardId: card.id, dryRun: true });
    assert.equal(preview.outcomes[0].state, 'blocked');
    assert.equal(devAlerts.length, 0, 'dry runs do not page');

    alertAvailable = false;
    const failedPreflight = await run('2026-12-14T13:05:00Z', { cardId: card.id });
    assert.equal(failedPreflight.counts.error, 2, 'paging failures make the automation run fail');
    const blockedTask = await getTaskConsistent(client, day.id);
    assert.equal(blockedTask?.guestReminder?.state, 'blocked');
    assert.equal(blockedTask?.guestReminder?.alertedFingerprint, undefined);
    assert.equal(devAlerts.length, 2);

    alertAvailable = true;
    const preflight = await run('2026-12-14T13:20:00Z', { cardId: card.id });
    assert.deepEqual(preflight.outcomes.map((o) => [o.section, o.state, o.opensAt]), [
      ['day-before', 'blocked', '2026-12-15T16:00:00.000Z'],
      ['day-of', 'blocked', '2026-12-16T13:00:00.000Z'],
    ]);
    assert.equal(devAlerts.length, 4, 'retry the dev pages in preflight');
    assert.match(devAlerts[3].reason, /is "proposed", not "active"/);
    assert.ok(devAlerts[3].reason.includes(card.id));
    assert.ok(devAlerts[3].reason.includes(day.id));
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'todo');
    assert.equal(sent.length, 0);

    await run('2026-12-14T13:35:00Z', { cardId: card.id });
    assert.equal(devAlerts.length, 4);
    templateStatus = 'active';
    const recoveredDayBefore = await run('2026-12-15T16:00:00Z', { cardId: card.id });
    assert.equal(recoveredDayBefore.outcomes[0].state, 'sent');
    const recovered = await run('2026-12-16T13:05:00Z', { cardId: card.id });
    assert.equal(recovered.outcomes[0].state, 'sent');
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'done');
    assert.equal(sent.length, 2);
    assert.match(decoded(0), /^To: guest@example\.test\r$/m);
  });

  it('refuses to send while the speaker room is the public DTC join URL', async () => {
    const { card } = await eventCard();
    siteEvent = { ...siteEvent!, zoom_join_url: 'https://us06web.zoom.us/j/81234567890' };
    const result = await run('2026-12-09T16:05:00Z', { cardId: card.id, dryRun: true });
    assert.match(result.outcomes[0].blockers!.join('\n'), /^PRIVACY: the speaker's private Zoom room is set as the public join URL of DTC event 475/m);
  });

  it('blocks on a missing DTC event, a missing guest email, a time mismatch and an unapproved template', async () => {
    templateStatus = 'proposed';
    const { card } = await eventCard({ guestEmails: [], cardLinks: [] });
    const result = await run('2026-12-09T16:05:00Z', { cardId: card.id });
    const blockers = result.outcomes[0].blockers!.join('\n');
    const pending = await eventCard();
    const approvalPreview = await run('2026-12-09T16:05:00Z', { cardId: pending.card.id, dryRun: true });
    assert.equal(approvalPreview.outcomes[0].state, 'blocked');
    assert.match(approvalPreview.outcomes[0].email!.subject, /^Your DataTalks\.Club webinar on /, 'an unapproved template still previews');
    assert.match(blockers, /"proposed", not "active"/);
    assert.match(blockers, /^DTC event page: the Card has no DTC site "Event page" link/m);
    assert.match(blockers, /the Card has no guest email/);
    assert.equal(sent.length, 0);

    templateStatus = 'active';
    const moved = await eventCard();
    siteEvent = { ...siteEvent!, start_datetime: '2026-12-16T17:00:00+00:00' };
    const mismatch = await run('2026-12-09T16:05:00Z', { cardId: moved.card.id, dryRun: true });
    assert.match(mismatch.outcomes[0].blockers!.join('\n'), /the DTC event .* and the Card event time .* differ/);
  });

  it('asks Gmail before resending a claimed reminder, and skips reminders whose window has passed', async () => {
    const { card, week, day } = await eventCard();
    await updateTask(client, week.id, { expectedVersion: week.version, patch: { guestReminder: { section: 'week-before', state: 'sending', messageIdHeader: reminderMessageIdHeader(week.id, 'week-before'), claimedAt: '2026-12-09T16:05:00Z' } } });
    gmailLookupAnswer = 'found';
    const recovered = await run('2026-12-09T16:20:00Z', { cardId: card.id });
    assert.equal(recovered.outcomes[0].state, 'sent');
    assert.equal(recovered.outcomes[0].gmailMessageId, 'gmail-earlier');
    assert.equal(sent.length, 0, 'found in Gmail, so not resent');
    assert.match(lookups[0], /rfc822msgid:<guest-reminder\.week-before\./);

    alertAvailable = false;
    const failedAlert = await run('2026-12-16T16:30:00Z', { cardId: card.id });
    assert.equal(failedAlert.outcomes[0].state, 'error');
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'todo');
    alertAvailable = true;
    const missed = await run('2026-12-16T16:45:00Z', { cardId: card.id });
    assert.equal(missed.outcomes[0].state, 'missed');
    assert.equal(devAlerts.length, 4, 'both missed reminder alerts are retried');
    assert.match(devAlerts[3].reason, /Missed:/);
    assert.equal(sent.length, 0);
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'skipped');
  });

  it('supersedes an unsent week-before reminder and skips guest-less events', async () => {
    const { card, week } = await eventCard();
    const late = await run('2026-12-16T10:00:00Z', { cardId: card.id });
    assert.equal(late.outcomes[0].state, 'superseded');
    assert.equal((await getTaskConsistent(client, week.id))?.status, 'skipped');

    siteEvent = { ...siteEvent!, speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }] };
    const solo = await eventCard({ guestEmails: ['alexey@datatalks.club'] });
    const result = await run('2026-12-09T16:05:00Z', { cardId: solo.card.id });
    assert.deepEqual(result.outcomes.map((o) => o.state), ['not-applicable', 'not-applicable']);
  });

  async function rescheduledPodcastCard(): Promise<{ card: Card; novWeek: Task; novDay: Task; stream: Task }> {
    const defs = PODCAST.taskDefinitions!;
    const card = await createCard(client, {
      templateId: PODCAST.id,
      templateVersion: PODCAST.version,
      templateDefinitionSnapshot: templateCardDefinitionSnapshot(PODCAST, defs.map((d) => d.refId)),
      selectedOptionalGroups: [],
      title: 'Reliable Systems Engineering',
      stage: 'announced',
      anchorDate: '2026-12-15',
      ownerId: ORIN,
      guestEmails: [GUEST],
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/957/reliable-systems-engineering' },
        { name: 'Q&A', url: 'https://qna.dtcdev.click/r/podcast-reliable-systems' },
      ],
      eventTime: {
        startIso: '2026-12-15T14:00:00.000Z',
        endIso: '2026-12-15T15:00:00.000Z',
        timeZone: 'Europe/Berlin',
        durationMinutes: 60,
        eventKey: 'hold_synthetic_reschedule',
        googleEventIds: { 'orin@datatalks.club': 'invite-dec15' },
        sync: 'synced',
        syncStartedAt: '2026-11-03T07:17:26.328Z',
      },
    });
    const novWeekCreated = await createTask(client, {
      description: 'Remind the guest about the event',
      date: '2026-10-26',
      cardId: card.id,
      templateId: PODCAST.id,
      templateVersion: PODCAST.version,
      templateTaskRef: 'remind-guest-7d',
      templateOffsetDays: -7,
      templateTaskOrder: 0,
      templateDefinitionSnapshot: templateTaskDefinitionSnapshot(PODCAST, defs[0], 0, '2026-11-02'),
      assigneeId: ORIN,
    });
    const novWeek = await updateTask(client, novWeekCreated.id, {
      expectedVersion: novWeekCreated.version,
      patch: {
        status: 'done',
        completedAt: '2026-10-26T09:22:52.545Z',
        completedBy: ORIN,
        link: 'https://mail.google.com/mail/u/0/#all/1a11111111111111',
        comment: 'Manual week-before reminder sent for Nov 2 occurrence (msg 1a11111111111111).',
        notesLog: [{ id: 'note-nov-week', authorId: ORIN, createdAt: '2026-10-26T09:22:52.545Z', text: 'Manual week-before reminder sent for Nov 2 occurrence.' }],
      },
    });
    const novDayCreated = await createTask(client, {
      description: 'Remind the guest about the event',
      date: '2026-11-01',
      cardId: card.id,
      templateId: PODCAST.id,
      templateVersion: PODCAST.version,
      templateTaskRef: 'remind-guest-1d',
      templateOffsetDays: -1,
      templateTaskOrder: 1,
      templateDefinitionSnapshot: templateTaskDefinitionSnapshot(PODCAST, defs[1], 1, '2026-11-02'),
      dependsOn: [novWeek.id],
      assigneeId: ORIN,
    });
    const novDay = await updateTask(client, novDayCreated.id, {
      expectedVersion: novDayCreated.version,
      patch: {
        status: 'done',
        completedAt: '2026-11-01T07:25:24.296Z',
        completedBy: ORIN,
        link: 'https://mail.google.com/mail/u/0/#all/1a22222222222222',
        comment: 'Manual day-before reminder sent for Nov 2 occurrence (msg 1a22222222222222).',
        notesLog: [{ id: 'note-nov-day', authorId: ORIN, createdAt: '2026-11-01T07:25:24.296Z', text: 'Manual day-before reminder sent for Nov 2 occurrence.' }],
      },
    });
    const stream = await createTask(client, {
      description: 'Actual stream',
      date: '2026-12-15',
      status: 'waiting',
      waitingFor: 'Recording Tue 15 Dec 2026 15:00 Berlin',
      followUpAt: '2026-12-15',
      followUpChannel: 'calendar',
      cardId: card.id,
      templateTaskRef: 'actual-stream',
      templateOffsetDays: 0,
      assigneeId: ORIN,
    });
    return { card: (await getCardConsistent(client, card.id))!, novWeek, novDay, stream };
  }

  it('recovers one Dec 15 day-of reminder after a confirmed reschedule from November without touching historical DONE Tasks or replaying November threads', async () => {
    templateStatus = 'proposed';
    invite = {
      id: 'invite-dec15',
      status: 'confirmed',
      location: ZOOM,
      organizer: { email: 'orin@datatalks.club' },
      start: { dateTime: '2026-12-15T13:55:00Z' },
      attendees: [{ email: GUEST, responseStatus: 'accepted' }, { email: 'alexey@datatalks.club', responseStatus: 'accepted' }],
    };
    siteEvent = {
      id: '22222222-3333-4444-5555-666666666666',
      public_id: 957,
      slug: 'reliable-systems-engineering',
      status: 'upcoming',
      type: 'podcast',
      title: 'Reliable Systems Engineering',
      public_url: 'https://datatalks.club/events/957/reliable-systems-engineering',
      start_datetime: '2026-12-15T15:00:00+01:00',
      end_datetime: '2026-12-15T16:00:00+01:00',
      speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }],
      zoom_join_url: '',
      qna_url: 'https://datatalks.club/events/957/reliable-systems-engineering/qna/',
      qna_shared: false,
    } as SiteEvent;

    const { card, novWeek, novDay } = await rescheduledPodcastCard();
    const expectedDayTaskId = occurrenceReminderTaskId(card.id, 'day-of', '2026-12-15T14:00:00.000Z');

    // Dry-run across the 12:00 to 14:50 CET (11:00 to 13:50 UTC) window writes nothing and sends nothing.
    for (const instant of ['2026-12-15T11:00:00Z', '2026-12-15T12:30:00Z', '2026-12-15T13:49:00Z']) {
      const dry = await run(instant, { cardId: card.id, dryRun: true });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.outcomes.length, 1, `expected exactly one Dec 15 day-of outcome at ${instant}`);
      const [outcome] = dry.outcomes;
      assert.equal(outcome.taskId, expectedDayTaskId);
      assert.equal(outcome.section, 'day-of');
      assert.equal(outcome.state, 'blocked', 'proposed template blocks send');
      assert.equal(outcome.eventStart, '2026-12-15T14:00:00.000Z');
      assert.equal(outcome.opensAt, '2026-12-15T11:00:00.000Z');
      assert.equal(outcome.closesAt, '2026-12-15T13:50:00.000Z');
      assert.match(outcome.blockers!.join('\n'), /"proposed", not "active"/);
      assert.equal(outcome.email?.subject, 'Zoom link for your DataTalks.Club podcast on Tuesday, 15 December 2026');
      assert.match(outcome.email!.body, /Tuesday, 15 December 2026 at 15:00 CET/);
      assert.match(outcome.email!.body, /Please join at 14:55 CET/);
      assert.equal(outcome.email?.threadId, undefined, 'must not replay the November week-before Gmail thread');
    }
    assert.equal(await getTaskConsistent(client, expectedDayTaskId), null, 'dry run must not persist a Task');
    assert.equal(sent.length, 0);

    // Global dry-run (without cardId) also discovers the rescheduled Card before any occurrence Task is persisted.
    const globalDry = await run('2026-12-15T11:00:00Z', { dryRun: true });
    assert.deepEqual(
      globalDry.outcomes.filter((o) => o.cardId === card.id).map((o) => [o.section, o.state, o.taskId]),
      [['day-of', 'blocked', expectedDayTaskId]],
    );
    assert.equal(await getTaskConsistent(client, expectedDayTaskId), null, 'global dry run must not persist a Task');

    // Both Zoom Tasks are scheduled once, even though the week-before lead time has elapsed.
    const [scheduledA, scheduledB] = await Promise.all([
      run('2026-12-11T00:15:00Z', { cardId: card.id }),
      run('2026-12-11T00:15:00Z', { cardId: card.id }),
    ]);
    const expectedDayBeforeId = occurrenceReminderTaskId(card.id, 'day-before', '2026-12-15T14:00:00.000Z');
    const expectedSchedule = [['day-before', 'scheduled', expectedDayBeforeId], ['day-of', 'scheduled', expectedDayTaskId]];
    assert.deepEqual(scheduledA.outcomes.map((o) => [o.section, o.state, o.taskId]), expectedSchedule);
    assert.deepEqual(scheduledB.outcomes.map((o) => [o.section, o.state, o.taskId]), expectedSchedule);
    assert.equal(sent.length, 0, 'no email or alert sent during scheduled pre-window run');

    const cardTasksAfterSchedule = await listTasksByCardConsistent(client, card.id);
    assert.equal(cardTasksAfterSchedule.length, 5, 'two deterministic occurrence Tasks alongside the 3 existing Tasks');

    // Template update planning stays clean because occurrence-scoped Tasks do not collide with Template taskRefs.
    const freshCard = (await getCardConsistent(client, card.id))!;
    const plan = buildCardTemplateUpdatePlan(freshCard, cardTasksAfterSchedule, PODCAST);
    assert.equal(plan.taskUpdates.some((u) => u.action === 'conflict'), false);
    assert.equal(plan.taskUpdates.some((u) => u.before?.id === expectedDayTaskId), false);

    // The dry run reports the expired day-before window alongside the current day-of outcome.
    const dryAfterSchedule = await run('2026-12-15T11:00:00Z', { cardId: card.id, dryRun: true });
    assert.deepEqual(dryAfterSchedule.outcomes.map((o) => [o.taskId, o.state]), [
      [expectedDayBeforeId, 'missed'],
      [expectedDayTaskId, 'blocked'],
    ]);

    // Once the template becomes active, dry-run reports would-send without delivering anything.
    templateStatus = 'active';
    const dryActive = await run('2026-12-15T11:00:00Z', { cardId: card.id, dryRun: true });
    assert.deepEqual(dryActive.outcomes.map((o) => o.state), ['missed', 'would-send']);
    assert.equal(dryActive.outcomes[1].email?.threadId, undefined);
    assert.equal(sent.length, 0);

    // Historical November Tasks remain completely untouched across every run.
    const afterNovWeek = (await getTaskConsistent(client, novWeek.id))!;
    const afterNovDay = (await getTaskConsistent(client, novDay.id))!;
    assert.deepEqual(afterNovWeek, novWeek);
    assert.deepEqual(afterNovDay, novDay);
  });

  it('supports repeated reschedules (including back to an earlier future slot), existing open reminders, and >7d occurrence pairs without duplicate tasks', async () => {
    templateStatus = 'proposed';
    invite = {
      id: 'invite-dec15',
      status: 'confirmed',
      location: ZOOM,
      organizer: { email: 'orin@datatalks.club' },
      start: { dateTime: '2026-12-22T13:55:00Z' },
      attendees: [{ email: GUEST, responseStatus: 'accepted' }],
    };
    siteEvent = {
      id: '33333333-4444-5555-6666-777777777777',
      public_id: 958,
      slug: 'repeated-reschedule-podcast',
      status: 'upcoming',
      type: 'podcast',
      title: 'Repeated Reschedule Podcast',
      public_url: 'https://datatalks.club/events/958/repeated-reschedule-podcast',
      start_datetime: '2026-12-22T15:00:00+01:00',
      end_datetime: '2026-12-22T16:00:00+01:00',
      speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }],
      zoom_join_url: '',
      qna_url: 'https://datatalks.club/events/958/repeated-reschedule-podcast/qna/',
      qna_shared: false,
    } as SiteEvent;

    const { card, novWeek, novDay } = await rescheduledPodcastCard();
    await updateCard(client, card.id, {
      expectedVersion: card.version,
      patch: {
        anchorDate: '2026-12-22',
        cardLinks: [
          { name: 'Event page', url: 'https://datatalks.club/events/958/repeated-reschedule-podcast' },
          { name: 'Q&A', url: 'https://qna.dtcdev.click/r/podcast-reliable-systems' },
        ],
        eventTime: {
          ...card.eventTime!,
          startIso: '2026-12-22T14:00:00.000Z',
          endIso: '2026-12-22T15:00:00.000Z',
          syncStartedAt: '2026-12-10T10:00:00.000Z',
        },
      },
    });

    // Reschedule B (>7d away at 2026-12-12): all three reminders are scheduled for Dec 22.
    const firstMove = await run('2026-12-12T10:00:00Z', { cardId: card.id });
    assert.deepEqual(firstMove.outcomes.map((o) => [o.section, o.state]), [['week-before', 'scheduled'], ['day-before', 'scheduled'], ['day-of', 'scheduled']]);
    const dec22Week0 = occurrenceReminderTaskId(card.id, 'week-before', '2026-12-22T14:00:00.000Z', 0);
    const dec22Day0 = occurrenceReminderTaskId(card.id, 'day-of', '2026-12-22T14:00:00.000Z', 0);
    assert.equal(firstMove.outcomes[0].taskId, dec22Week0);
    const dec22DayBefore0 = occurrenceReminderTaskId(card.id, 'day-before', '2026-12-22T14:00:00.000Z', 0);
    assert.equal(firstMove.outcomes[1].taskId, dec22DayBefore0);
    assert.equal(firstMove.outcomes[2].taskId, dec22Day0);

    // Reschedule C (<7d away: moved to 2026-12-15 at 15:00 CET while evaluated on 2026-12-12).
    const cardB = (await getCardConsistent(client, card.id))!;
    invite = { ...invite!, start: { dateTime: '2026-12-15T13:55:00Z' } };
    siteEvent = { ...siteEvent!, start_datetime: '2026-12-15T15:00:00+01:00', end_datetime: '2026-12-15T16:00:00+01:00' };
    await updateCard(client, card.id, {
      expectedVersion: cardB.version,
      patch: {
        anchorDate: '2026-12-15',
        eventTime: { ...cardB.eventTime!, startIso: '2026-12-15T14:00:00.000Z', endIso: '2026-12-15T15:00:00.000Z', syncStartedAt: '2026-12-12T11:00:00.000Z' },
      },
    });

    // Dry-run immediately sees only C's day-of reminder without persisting or sending.
    const drySecondMove = await run('2026-12-15T11:00:00Z', { cardId: card.id, dryRun: true });
    assert.deepEqual(drySecondMove.outcomes.map((o) => [o.section, o.state, o.eventStart]), [['day-of', 'blocked', '2026-12-15T14:00:00.000Z']]);

    // The live run supersedes B's unsent Tasks and schedules C's two Zoom reminders.
    const liveSecondMove = await run('2026-12-12T12:00:00Z', { cardId: card.id });
    assert.deepEqual(liveSecondMove.outcomes.map((o) => [o.section, o.state]), [['day-before', 'scheduled'], ['day-of', 'scheduled']]);
    assert.equal((await getTaskConsistent(client, dec22Week0))?.status, 'skipped');
    assert.equal((await getTaskConsistent(client, dec22Day0))?.status, 'skipped');
    assert.equal((await getTaskConsistent(client, dec22Day0))?.guestReminder?.state, 'superseded-occurrence');
    assert.equal((await getTaskConsistent(client, dec22DayBefore0))?.guestReminder?.state, 'superseded-occurrence');

    // Reschedule back to B (2026-12-22): creates attempt-1 Tasks without reopening skipped attempt-0 Tasks.
    const cardC = (await getCardConsistent(client, card.id))!;
    invite = { ...invite!, start: { dateTime: '2026-12-22T13:55:00Z' } };
    siteEvent = { ...siteEvent!, start_datetime: '2026-12-22T15:00:00+01:00', end_datetime: '2026-12-22T16:00:00+01:00' };
    await updateCard(client, card.id, {
      expectedVersion: cardC.version,
      patch: {
        anchorDate: '2026-12-22',
        eventTime: { ...cardC.eventTime!, startIso: '2026-12-22T14:00:00.000Z', endIso: '2026-12-22T15:00:00.000Z', syncStartedAt: '2026-12-12T13:00:00.000Z' },
      },
    });
    const moveBack = await run('2026-12-12T14:00:00Z', { cardId: card.id });
    const dec22Day1 = occurrenceReminderTaskId(card.id, 'day-of', '2026-12-22T14:00:00.000Z', 1);
    const dec22DayBefore1 = occurrenceReminderTaskId(card.id, 'day-before', '2026-12-22T14:00:00.000Z', 1);
    assert.equal(moveBack.outcomes.find((o) => o.section === 'day-of')?.taskId, dec22Day1);
    assert.equal(moveBack.outcomes.find((o) => o.section === 'day-before')?.taskId, dec22DayBefore1);
    assert.equal((await getTaskConsistent(client, dec22Day0))?.status, 'skipped', 'attempt-0 Task stays skipped, never reopened');
    assert.deepEqual(await getTaskConsistent(client, novWeek.id), novWeek);
    assert.deepEqual(await getTaskConsistent(client, novDay.id), novDay);
    assert.equal(sent.length, 0);
  });

  it('keeps non-rescheduled manual receipts, unconfirmed proposals, closed/past/after-event Cards and fail-closed invite/site checks safe with zero sends', async () => {
    // 1. Non-rescheduled Card where week-before was manually completed for the current occurrence (no guestReminder field) and day-of is already open: no duplicate Task created.
    const normal = await eventCard();
    await updateTask(client, normal.week.id, {
      expectedVersion: normal.week.version,
      patch: {
        status: 'done',
        completedAt: '2026-12-09T14:20:00.000Z',
        completedBy: ORIN,
        link: 'https://mail.google.com/mail/u/0/#all/1a33333333333333',
        comment: 'Manual week-before reminder sent for Dec 16.',
      },
    });
    templateStatus = 'proposed';
    const normalDry = await run('2026-12-16T13:05:00Z', { cardId: normal.card.id, dryRun: true });
    assert.equal(normalDry.outcomes.length, 1, 'no duplicate week-before or day-of Task synthesized');
    assert.equal(normalDry.outcomes[0].taskId, normal.day.id, 'reuses the existing open day-of Task');
    assert.equal(normalDry.outcomes[0].email?.threadId, '1a33333333333333', 'same-occurrence manual week-before thread is still used');

    // 2. Unconfirmed proposed reschedule: no occurrence Task synthesized or created.
    const proposed = await rescheduledPodcastCard();
    await updateCard(client, proposed.card.id, {
      expectedVersion: proposed.card.version,
      patch: { eventTime: { ...proposed.card.eventTime!, status: 'proposed' } },
    });
    const proposedDry = await run('2026-12-15T11:00:00Z', { cardId: proposed.card.id, dryRun: true });
    assert.equal(proposedDry.outcomes.length, 0, 'unconfirmed proposed reschedule creates nothing');

    // 3. Past / in-progress window (at or after 14:50 CET = 13:50 UTC) and after-event stage: no occurrence Task synthesized or created.
    const closedWindow = await rescheduledPodcastCard();
    assert.equal((await run('2026-12-15T13:50:00Z', { cardId: closedWindow.card.id, dryRun: true })).outcomes.length, 0);
    assert.equal((await run('2026-12-15T14:30:00Z', { cardId: closedWindow.card.id, dryRun: true })).outcomes.length, 0);
    await updateCard(client, closedWindow.card.id, {
      expectedVersion: closedWindow.card.version,
      patch: { stage: 'after-event' },
    });
    assert.equal((await run('2026-12-15T11:00:00Z', { cardId: closedWindow.card.id, dryRun: true })).outcomes.length, 0);

    // 4. Fail-closed checks on a confirmed rescheduled occurrence: declined private invite, missing Q&A, and stale published DTC date all block send even when template is active.
    templateStatus = 'active';
    const failClosed = await rescheduledPodcastCard();
    await updateCard(client, failClosed.card.id, {
      expectedVersion: failClosed.card.version,
      patch: { cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/957/reliable-systems-engineering' }] },
    });
    invite = {
      id: 'invite-dec15',
      status: 'confirmed',
      location: ZOOM,
      organizer: { email: 'orin@datatalks.club' },
      start: { dateTime: '2026-12-15T13:55:00Z' },
      attendees: [{ email: GUEST, responseStatus: 'declined' }],
    };
    siteEvent = {
      id: '22222222-3333-4444-5555-666666666666',
      public_id: 957,
      slug: 'reliable-systems-engineering',
      status: 'upcoming',
      type: 'podcast',
      title: 'Reliable Systems Engineering',
      public_url: 'https://datatalks.club/events/957/reliable-systems-engineering',
      start_datetime: '2026-11-02T15:00:00+01:00',
      end_datetime: '2026-11-02T16:00:00+01:00',
      speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }],
      zoom_join_url: '',
    } as SiteEvent;
    const blockedDry = await run('2026-12-15T11:00:00Z', { cardId: failClosed.card.id, dryRun: true });
    assert.equal(blockedDry.outcomes.length, 1);
    assert.equal(blockedDry.outcomes[0].state, 'blocked');
    const reasons = blockedDry.outcomes[0].blockers!.join('\n');
    assert.match(reasons, /the DTC event .* and the Card event time .* differ/);
    assert.match(reasons, /declined the guest calendar invite/);
    assert.match(reasons, /<QNA_URL>: DTC event 957 has no public Q&A URL on datatalks\.club/);
    assert.equal(sent.length, 0);
  });

  const PROPOSED_BLOCKER = /^the reminder template .* is "proposed", not "active"/;
  const contact = (name: string, ...emails: string[]) => createCrmRecord(client, 'contact', { name, emails, active: true });
  const withInvitees = (...emails: string[]) => {
    invite = { ...invite!, attendees: [...emails.map((email) => ({ email, responseStatus: 'accepted' })), { email: 'alexey@datatalks.club' }] };
  };
  async function dayOnly(overrides: Record<string, unknown>) {
    const made = await eventCard(overrides);
    await updateTask(client, made.week.id, { expectedVersion: made.week.version, patch: { status: 'done', comment: 'Manual week-before reminder.' } });
    return made;
  }

  it('addresses only the sole DTC speaker when a coordinator is on the same invite, and keeps the coordinator there', async () => {
    const speaker = 'speaker.solo@example.test';
    const coordinator = 'pr.coordinator@example.test';
    await contact('Casey Coordinator', coordinator);
    withInvitees(speaker, coordinator);
    const { card, day } = await dayOnly({
      guestEmails: [speaker, coordinator],
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/475/live-qa' },
        { name: 'Q&A', url: 'https://qna.dtcdev.click/r/live-qa' },
        { name: 'Guest email', url: `mailto:${speaker}` },
      ],
    });

    // The proposed template is the only blocker left; the dry run shows who it would go to.
    templateStatus = 'proposed';
    const dry = await run('2026-12-16T13:05:00Z', { cardId: card.id, dryRun: true });
    const outcome = dry.outcomes[0];
    assert.equal(outcome.taskId, day.id);
    assert.equal(outcome.state, 'blocked');
    assert.equal(outcome.blockers!.length, 1);
    assert.match(outcome.blockers![0], PROPOSED_BLOCKER);
    assert.deepEqual(outcome.email!.to, [speaker], 'the coordinator is not a reminder recipient');
    assert.deepEqual(outcome.email!.cc, ['alexey@datatalks.club']);
    assert.match(outcome.email!.body, /^Hi Jane,/);
    assert.deepEqual(outcome.recipients, {
      speakers: [{ short: 'janedoe', name: 'Jane Doe', email: speaker, source: 'Card "Guest email" link' }],
      otherAttendees: [coordinator],
    });
    assert.equal(outcome.fields!['guest email'], 'ok');
    assert.equal(outcome.fields!['guest name'], 'ok');
    assert.deepEqual((await getCardConsistent(client, card.id))!.guestEmails, [speaker, coordinator], 'the coordinator stays on the Card');
    assert.equal(sent.length, 0);

    // A declined or pending coordinator does not block the speaker's reminder.
    invite = { ...invite!, attendees: [{ email: speaker, responseStatus: 'accepted' }, { email: coordinator, responseStatus: 'declined' }] };
    templateStatus = 'active';
    const live = await run('2026-12-16T13:05:00Z', { cardId: card.id });
    assert.equal(live.outcomes[0].state, 'sent');
    assert.equal(sent.length, 1);
    assert.match(decoded(0), /^To: speaker\.solo@example\.test\r$/m);
    assert.doesNotMatch(decoded(0), /pr\.coordinator@example\.test/);
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'done');
  });

  it('maps several DTC speakers to one verified email each through CRM contacts', async () => {
    const jane = 'jane.multi@example.test';
    const raj = 'raj.multi@example.test';
    const assistant = 'assistant.multi@example.test';
    await contact('Jane Doe', jane);
    await contact('Raj Patel', raj);
    siteEvent = { ...siteEvent!, speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }, { short: 'rajpatel', name: 'Raj Patel' }] };
    withInvitees(jane, raj, assistant);
    const { card } = await dayOnly({ guestEmails: [assistant, raj, jane] });
    const dry = await run('2026-12-16T13:05:00Z', { cardId: card.id, dryRun: true });
    const outcome = dry.outcomes[0];
    assert.equal(outcome.state, 'would-send');
    assert.deepEqual(outcome.email!.to, [jane, raj], 'speakers in the DTC event order');
    assert.match(outcome.email!.body, /^Hi Jane and Raj,/);
    assert.deepEqual(outcome.recipients!.otherAttendees, [assistant]);
    assert.deepEqual(outcome.recipients!.speakers.map((s) => [s.short, s.email, s.source]), [['janedoe', jane, 'CRM contact'], ['rajpatel', raj, 'CRM contact']]);
    assert.equal(sent.length, 0);
  });

  it('fails closed on an unmatched, ambiguous or shared speaker address and on a missing private invite', async () => {
    const two = [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }, { short: 'rajpatel', name: 'Raj Patel' }];
    const blockersOf = async (overrides: Record<string, unknown>, resolved = false) => {
      const { card } = await dayOnly(overrides);
      const result = await run('2026-12-16T13:05:00Z', { cardId: card.id, dryRun: true });
      assert.equal(result.outcomes[0].state, 'blocked');
      assert.equal(result.outcomes[0].email, undefined, 'no preview');
      if (!resolved) assert.equal(result.outcomes[0].recipients, undefined, 'no recipients');
      return result.outcomes[0].blockers!.join('\n');
    };

    // Two guests, one speaker, nothing says which is the speaker: the attendee count is not an identity.
    withInvitees('first.unmatched@example.test', 'second.unmatched@example.test');
    assert.match(
      await blockersOf({ guestEmails: ['first.unmatched@example.test', 'second.unmatched@example.test'] }),
      /^guest email: no verified email among the 2 guest emails for DTC speaker Jane Doe; /m,
    );

    // The Card "Guest email" link names an address CRM ties to someone else.
    await contact('Casey Other', 'casey.other@example.test');
    withInvitees('casey.other@example.test', 'jane.unknown@example.test');
    assert.match(
      await blockersOf({ guestEmails: ['casey.other@example.test', 'jane.unknown@example.test'], cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/475/live-qa' }, { name: 'Q&A', url: 'https://qna.dtcdev.click/r/live-qa' },
        { name: 'Guest email', url: 'mailto:casey.other@example.test' },
      ] }),
      /no verified email among the 2 guest emails for DTC speaker Jane Doe/,
    );

    // Equal counts of guests and speakers are not a mapping either: one speaker stays unmatched.
    siteEvent = { ...siteEvent!, speakers: two };
    await contact('Jane Doe', 'jane.partial@example.test');
    withInvitees('jane.partial@example.test', 'someone.partial@example.test');
    const partial = await blockersOf({ guestEmails: ['jane.partial@example.test', 'someone.partial@example.test'] });
    assert.match(partial, /no verified email among the 2 guest emails for DTC speaker Raj Patel/);
    assert.doesNotMatch(partial, /speaker Jane Doe/);

    // Two addresses for one speaker.
    await contact('Raj Patel', 'raj.one@example.test');
    await contact('Raj Patel', 'raj.two@example.test');
    withInvitees('jane.partial@example.test', 'raj.one@example.test', 'raj.two@example.test');
    assert.match(
      await blockersOf({ guestEmails: ['jane.partial@example.test', 'raj.one@example.test', 'raj.two@example.test'] }),
      /DTC speaker Raj Patel matches several guest emails \(raj\.one@example\.test, raj\.two@example\.test\)/,
    );

    // One address shared by two people.
    await contact('Jane Doe', 'team.shared@example.test');
    await contact('Raj Patel', 'team.shared@example.test');
    withInvitees('team.shared@example.test');
    assert.match(
      await blockersOf({ guestEmails: ['team.shared@example.test'] }),
      /team\.shared@example\.test is shared by several CRM contacts \(Jane Doe, Raj Patel\)/,
    );

    // No private guest invite: the verified speaker still gets nothing.
    siteEvent = { ...siteEvent!, speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }] };
    const noInvite = await blockersOf({
      guestEmails: [GUEST, 'pr.noinvite@example.test'],
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/475/live-qa' }, { name: 'Q&A', url: 'https://qna.dtcdev.click/r/live-qa' },
        { name: 'Guest email', url: `mailto:${GUEST}` },
      ],
      eventTime: { startIso: START, endIso: END, timeZone: 'Europe/Berlin', durationMinutes: 60, eventKey: 'card:x', googleEventIds: {}, sync: 'synced', syncStartedAt: '2026-12-01T00:00:00.000Z' },
    }, true);
    assert.match(noInvite, /<SPEAKER_ZOOM_URL>: the Card has no private guest calendar invite/);
    assert.equal(sent.length, 0);
  });

  it('refuses one address for two speakers and keeps the sole-guest and intake mappings', () => {
    const speakers = [{ short: 'janedoe', name: 'Jane Doe' }, { short: 'rajpatel', name: 'Raj Patel' }];
    const duplicate = resolveSpeakerRecipients({
      speakers,
      guests: ['same@example.test'],
      claims: [
        { email: 'same@example.test', name: 'Jane Doe', source: 'CRM contact' },
        { email: 'same@example.test', name: 'Raj Patel', source: 'guest intake' },
      ],
    });
    assert.equal(duplicate.ok, false);
    assert.match(!duplicate.ok ? duplicate.problem : '', /same@example\.test is the address of several DTC speakers \(Jane Doe, Raj Patel\)/);

    const sole = resolveSpeakerRecipients({ speakers: [speakers[0]], guests: ['only@example.test'], claims: [] });
    assert.deepEqual(sole.ok && sole.speakers.map((s) => [s.email, s.source]), [['only@example.test', 'the only guest on the private invite']]);

    const intake = resolveSpeakerRecipients({
      speakers: [{ short: 'janedoe', name: 'Jane Doe' }],
      guests: ['pr@example.test', 'JANE@example.test'.toLowerCase()],
      claims: [{ email: 'JANE@example.test', name: 'Jane', source: 'guest intake' }],
    });
    assert.deepEqual(intake.ok && [intake.speakers.map((s) => s.email), intake.otherAttendees], [['jane@example.test'], ['pr@example.test']]);

    const accents = resolveSpeakerRecipients({
      speakers: [{ short: 'jlopez', name: 'José López' }, { short: 'rajpatel', name: 'Raj Patel' }],
      guests: ['jose@example.test', 'raj@example.test'],
      claims: [{ email: 'jose@example.test', name: 'Jose Antonio Lopez', source: 'CRM contact' }, { email: 'raj@example.test', name: 'raj patel', source: 'CRM contact' }],
    });
    assert.deepEqual(accents.ok && accents.speakers.map((s) => s.email), ['jose@example.test', 'raj@example.test']);
  });

  it('resolves distinct and shared native datatalks.club qna_url values verbatim, ignores stale qna.dtcdev.click rooms, and fails closed when missing or ambiguous', async () => {
    // 1. Distinct native event with stale legacy card.qna + cardLinks Q&A (SerpApi shape) + proposed template:
    //    resolves native qna_url, keeps Q&A room field ok, blocks solely on proposed template, sends nothing.
    templateStatus = 'proposed';
    siteEvent = {
      ...siteEvent!,
      public_id: 469,
      slug: 'giving-ai-agents-reliable-access-to-the-web',
      type: 'podcast',
      title: 'Giving AI Agents Reliable Access to the Web',
      public_url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web',
      qna_url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/',
      qna_shared: false,
    };
    const distinct = await dayOnly({
      ...templateLink(PODCAST),
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web' },
        { name: 'Q&A', url: 'https://qna.dtcdev.click/r/podcast-ai-agents-web-access' },
      ],
      qna: {
        roomId: 'legacy-room-469',
        slug: 'web-scraping-at-scale-f13683f7',
        url: 'https://qna.dtcdev.click/r/web-scraping-at-scale-f13683f7',
        presentUrl: 'https://qna.dtcdev.click/admin/rooms/legacy-room-469/present',
        createdAt: '2026-11-21T00:00:00.000Z',
      },
    });
    const distinctDry = await run('2026-12-16T13:05:00Z', { cardId: distinct.card.id, dryRun: true });
    assert.equal(distinctDry.outcomes.length, 1);
    assert.equal(distinctDry.outcomes[0].state, 'blocked');
    assert.equal(distinctDry.outcomes[0].fields!['Q&A room'], 'ok');
    assert.equal(distinctDry.outcomes[0].blockers!.length, 1);
    assert.match(distinctDry.outcomes[0].blockers![0], PROPOSED_BLOCKER);
    assert.match(
      distinctDry.outcomes[0].email!.body,
      /Questions: https:\/\/datatalks\.club\/events\/469\/giving-ai-agents-reliable-access-to-the-web\/qna\//,
    );
    assert.doesNotMatch(distinctDry.outcomes[0].email!.body, /qna\.dtcdev\.click/);

    // 2. Shared series room URL (`/events/series/qna/<uuid>/`) and shared cohort-host event URL (`/events/473/.../qna/` on event 474):
    //    both preserve the exact shared-room URL verbatim.
    templateStatus = 'active';
    const sharedSeriesUrl = 'https://datatalks.club/events/series/qna/e374a220-ea64-41c0-acaf-55e7b9efdd7a/';
    siteEvent = {
      ...siteEvent!,
      public_id: 472,
      slug: 'de-zoomcamp-pre-course-qa-1',
      type: 'webinar',
      title: 'DE Zoomcamp Pre-Course Q&A 1',
      public_url: 'https://datatalks.club/events/472/de-zoomcamp-pre-course-qa-1',
      qna_url: sharedSeriesUrl,
      qna_shared: true,
    };
    const seriesEvent = await dayOnly({
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/472/de-zoomcamp-pre-course-qa-1' },
        { name: 'Q&A', url: sharedSeriesUrl },
      ],
    });
    const seriesDry = await run('2026-12-16T13:05:00Z', { cardId: seriesEvent.card.id, dryRun: true });
    assert.equal(seriesDry.outcomes[0].state, 'would-send');
    assert.equal(seriesDry.outcomes[0].fields!['Q&A room'], 'ok');
    assert.ok(seriesDry.outcomes[0].email!.body.includes(`Questions: ${sharedSeriesUrl}`));

    const sharedHostUrl = 'https://datatalks.club/events/473/de-zoomcamp-cohort-host/qna/';
    siteEvent = {
      ...siteEvent!,
      public_id: 474,
      slug: 'de-zoomcamp-office-hours',
      type: 'webinar',
      title: 'DE Zoomcamp Office Hours',
      public_url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours',
      qna_url: sharedHostUrl,
      qna_shared: true,
    };
    const cohortHostEvent = await dayOnly({
      cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours' }],
    });
    const cohortHostDry = await run('2026-12-16T13:05:00Z', { cardId: cohortHostEvent.card.id, dryRun: true });
    assert.equal(cohortHostDry.outcomes[0].state, 'would-send');
    assert.ok(cohortHostDry.outcomes[0].email!.body.includes(`Questions: ${sharedHostUrl}`));

    // 3. Fail-closed checks:
    // 3a. Empty siteEvent.qna_url even when stale qna.dtcdev.click AND explicit Card native Q&A link exist.
    siteEvent = { ...siteEvent!, qna_url: '', qna_shared: false };
    const missingSiteQna = await dayOnly({
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours' },
        { name: 'Q&A', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours/qna/' },
      ],
      qna: {
        roomId: 'legacy-474',
        slug: 'legacy-474',
        url: 'https://qna.dtcdev.click/r/legacy-474',
        presentUrl: 'https://qna.dtcdev.click/admin/rooms/legacy-474/present',
        createdAt: '2026-11-20T00:00:00.000Z',
      },
    });
    const missingRes = await run('2026-12-16T13:05:00Z', { cardId: missingSiteQna.card.id, dryRun: true });
    assert.equal(missingRes.outcomes[0].state, 'blocked');
    assert.equal(missingRes.outcomes[0].email, undefined);
    assert.match(missingRes.outcomes[0].blockers!.join('\n'), /<QNA_URL>: DTC event 474 has no public Q&A URL on datatalks\.club/);

    // 3b. Malformed or non-native siteEvent.qna_url (legacy host, query string).
    for (const badSiteUrl of [
      'https://qna.dtcdev.click/r/legacy-474',
      'https://datatalks.club/events/474/de-zoomcamp-office-hours/qna/?utm=1',
    ]) {
      siteEvent = { ...siteEvent!, qna_url: badSiteUrl, qna_shared: false };
      const badSiteRes = await run('2026-12-16T13:05:00Z', { cardId: cohortHostEvent.card.id, dryRun: true });
      assert.equal(badSiteRes.outcomes[0].state, 'blocked');
      assert.match(badSiteRes.outcomes[0].blockers!.join('\n'), /<QNA_URL>: DTC event 474 returned an invalid native qna_url/);
    }

    // 3c. Foreign event qna_url without qna_shared=true, or series qna_url with qna_shared=false.
    siteEvent = { ...siteEvent!, qna_url: sharedHostUrl, qna_shared: false };
    const unsharedForeign = await run('2026-12-16T13:05:00Z', { cardId: cohortHostEvent.card.id, dryRun: true });
    assert.equal(unsharedForeign.outcomes[0].state, 'blocked');
    assert.match(unsharedForeign.outcomes[0].blockers!.join('\n'), /<QNA_URL>: DTC event 474 returned a qna_url for event 473 without qna_shared=true/);

    siteEvent = { ...siteEvent!, qna_url: sharedSeriesUrl, qna_shared: false };
    const unsharedSeries = await run('2026-12-16T13:05:00Z', { cardId: cohortHostEvent.card.id, dryRun: true });
    assert.equal(unsharedSeries.outcomes[0].state, 'blocked');
    assert.match(unsharedSeries.outcomes[0].blockers!.join('\n'), /<QNA_URL>: DTC event 474 returned a series qna_url while marking qna_shared=false/);

    // 3d. Explicit Card native Q&A link disagrees with siteEvent.qna_url, or Card holds malformed Q&A link, or multiple Event pages.
    siteEvent = {
      ...siteEvent!,
      qna_url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours/qna/',
      qna_shared: false,
    };
    const disagreeCard = await dayOnly({
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours' },
        { name: 'Q&A', url: sharedSeriesUrl },
      ],
    });
    const disagreeRes = await run('2026-12-16T13:05:00Z', { cardId: disagreeCard.card.id, dryRun: true });
    assert.equal(disagreeRes.outcomes[0].state, 'blocked');
    assert.match(disagreeRes.outcomes[0].blockers!.join('\n'), /<QNA_URL>: the Card native Q&A link .* disagrees with DTC event 474 qna_url/);

    const malformedCardLink = await dayOnly({
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours' },
        { name: 'Q&A', url: 'https://example.com/qna' },
      ],
    });
    const malformedRes = await run('2026-12-16T13:05:00Z', { cardId: malformedCardLink.card.id, dryRun: true });
    assert.equal(malformedRes.outcomes[0].state, 'blocked');
    assert.match(malformedRes.outcomes[0].blockers!.join('\n'), /<QNA_URL>: the Card "Q&A" link \(https:\/\/example\.com\/qna\) is not a valid datatalks\.club Q&A URL/);

    const twoEventPages = await dayOnly({
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours' },
        { name: 'Previous Event page', url: 'https://datatalks.club/events/475/live-qa' },
      ],
    });
    const twoPagesRes = await run('2026-12-16T13:05:00Z', { cardId: twoEventPages.card.id, dryRun: true });
    assert.equal(twoPagesRes.outcomes[0].state, 'blocked');
    assert.match(twoPagesRes.outcomes[0].blockers!.join('\n'), /multiple DTC site Event pages/);
    assert.equal(sent.length, 0);
  });
});
