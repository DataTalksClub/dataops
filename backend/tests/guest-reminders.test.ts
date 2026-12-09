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
import { createCard, getCardConsistent } from '../src/db/cards';
import { createTask, getTaskConsistent, updateTask } from '../src/db/tasks';
import { TABLE_TEMPLATES } from '../src/db/tableNames';
import { createUserWithId } from '../src/db/users';
import { runGuestReminders, findTemplateSection, gmailThreadIdFromLink, type GuestReminderDeps } from '../src/guestReminders/run';
import { reminderMessageIdHeader, sectionByKey } from '../src/guestReminders/schedule';
import { berlinDateLabel, berlinTimeLabel, guestLocalTimeClause, placeholdersIn } from '../src/guestReminders/values';
import { setSponsorDocEmailDepsForTests } from '../src/sponsorDocs/emailDelivery';
import { setKnowledgeEmailTemplateLoaderForTests } from '../src/sponsorDocs/knowledgeEmailTemplate';
import { templateLink } from './helpers/cardTemplate';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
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
  '### Day before: webinar',
  '',
  `${fence}text`,
  'Hi <RECIPIENT_NAME>,',
  '',
  'See you on <EVENT_DATE> at <EVENT_TIME_BERLIN>. Your Zoom link: <SPEAKER_ZOOM_URL>',
  '',
  'Please join at <JOIN_TIME_BERLIN>. Questions: <QNA_URL>',
  '',
  'Thanks,',
  '<SENDER_NAME>',
  fence,
].join('\n');

interface Sent { raw: string; body: Record<string, unknown> }

describe('guest reminder automation', () => {
  let client: DynamoDBDocumentClient;
  let templateStatus = 'active';
  let sent: Sent[] = [];
  let lookups: string[] = [];
  let gmailLookupAnswer: 'found' | 'not_found' = 'not_found';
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
    setKnowledgeEmailTemplateLoaderForTests(async (id) => ({ id, revision: 'kb-rev-1', markdown: MARKDOWN, status: templateStatus }));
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
          return new Response(JSON.stringify({ messages: gmailLookupAnswer === 'found' ? [{ id: 'gmail-earlier', threadId: 'thread-earlier' }] : [] }), { status: 200 });
        }
        throw new Error(`Unexpected email fetch ${url}`);
      }) as typeof fetch,
    });
    deps = {
      siteEvent: async () => siteEvent,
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
    sent = [];
    lookups = [];
    gmailLookupAnswer = 'not_found';
    invite = {
      id: 'invite-1', status: 'confirmed', location: ZOOM, organizer: { email: 'orin@datatalks.club' },
      start: { dateTime: '2026-12-16T15:55:00Z' }, attendees: [{ email: GUEST }, { email: 'alexey@datatalks.club' }],
    };
    siteEvent = {
      id: '11111111-2222-3333-4444-555555555555', public_id: 475, slug: 'live-qa', status: 'upcoming', type: 'webinar',
      title: 'Live Q&A', public_url: 'https://datatalks.club/events/475/live-qa', start_datetime: '2026-12-16T16:00:00+00:00', end_datetime: '2026-12-16T17:00:00+00:00',
      speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }, { short: 'janedoe', name: 'Jane Doe' }], zoom_join_url: '',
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
    assert.deepEqual(early.outcomes.map((o) => o.state), ['scheduled', 'scheduled']);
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

  it('sends each section once in its window, completes the Task with the Gmail ID and replies in the same thread', async () => {
    const { card, week, day } = await eventCard();
    const first = await run('2026-12-09T16:05:00Z', { cardId: card.id });
    assert.deepEqual(first.outcomes.map((o) => [o.section, o.state]), [['week-before', 'sent'], ['day-of', 'scheduled']]);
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

    const dayRun = await run('2026-12-16T13:05:00Z', { cardId: card.id });
    assert.deepEqual(dayRun.outcomes.map((o) => [o.section, o.state]), [['day-of', 'sent']]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].body.threadId, 'thread-1', 'the day-of reminder replies in the event thread');
    assert.match(decoded(1), /^Cc: alexey@datatalks\.club\r$/m, 'the thread Cc is not inherited');
    assert.match(decoded(1), /^In-Reply-To: <first@mail\.gmail\.com>\r$/m);
    const html = Buffer.from(bodyOf(decoded(1).split('text/html')[1] || ''), 'base64').toString('utf8');
    assert.match(html, /81234567890/, 'the private Zoom link goes to the guest');
    assert.match(html, /16:55 CET/);
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'done');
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
    assert.equal(sent.length, 1, 'only the internal alert goes out');
    assert.match(decoded(0), /^To: orin@datatalks\.club\r$/m);
    assert.match(decoded(0), /^Subject: Guest reminder blocked: Live Q&A with Jane\r$/m);
    const open = (await getTaskConsistent(client, day.id))!;
    assert.equal(open.status, 'todo');
    assert.match(open.comment || '', /^BLOCKED, not sent: /);
    assert.equal(open.notBeforeAt, undefined, 'a blocked reminder surfaces in the queue');

    await run('2026-12-16T13:20:00Z', { cardId: card.id });
    assert.equal(sent.length, 1, 'the same blocker is not alerted twice');
    assert.equal((await getTaskConsistent(client, day.id))!.notesLog?.filter((n) => /^BLOCKED/.test(n.text)).length, 1);

    invite = { ...invite!, location: ZOOM };
    const fixed = await run('2026-12-16T13:35:00Z', { cardId: card.id });
    assert.equal(fixed.outcomes[0].state, 'sent');
    assert.equal(sent[1].body.threadId, '1a23590739b17b83', 'a manual week-before send still gives the thread');
    assert.equal((await getTaskConsistent(client, day.id))?.status, 'done');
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

    const missed = await run('2026-12-16T16:30:00Z', { cardId: card.id });
    assert.equal(missed.outcomes[0].state, 'missed');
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
});
