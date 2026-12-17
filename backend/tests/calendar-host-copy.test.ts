import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DEFAULT_HOLD_GOOGLE_CALENDARS } from '../src/calendar/dapierBroker';
import { buildGuestInvite } from '../src/calendar/guestInvite';
import { writeGuestInvite } from '../src/calendar/guestInviteSync';
import {
  HOST_ENTRY_TITLE_SUFFIX,
  hostCopyEventId,
  hostCopyPlan,
  hostEntryPatch,
  hostEntryUid,
  hostOwnConnection,
  previewCardHostCopy,
  refreshHostCopyAfterCardWrite,
  removeCardHostEntry,
  syncCardHostCopy,
  syncHostCopies,
  syncHostCopyAfterInviteWrite,
} from '../src/calendar/hostCopySync';
import { hostCopyLines, privateHostDescription, withoutHostCopyLines } from '../src/calendar/hostStreamControl';
import { HOLD_ORGANIZER, fetchGoogleEvent, holdEventUid, type HoldGoogleDeps, type LiveGoogleEvent } from '../src/calendar/holdGoogleSync';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { createCard, updateCardAdditive } from '../src/db/cards';
import { getClient } from '../src/db/client';
import { createTemplate } from '../src/db/templates';
import { handler } from '../src/handler';
import { cardHostQnaLinks, hostQnaSource, resolveHostQnaLinks } from '../src/qna/hostLinks';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import type { Card } from '../src/types';
import { templateLink } from './helpers/cardTemplate';
import { policy } from './helpers/eventPolicy';
import { holdGoogleProvider } from './helpers/hold-google';
import { installOwnerAvailabilityFixture } from './helpers/owner-availability';

const [HOST] = DEFAULT_HOLD_GOOGLE_CALENDARS;
const zoomUrl = 'https://zoom.us/j/81000000007';
const DOC = 'https://dataops.example/podcast-docs/fixture';
const eventPage = 'https://datatalks.club/events/1/live-qa-fixture';
const room = `${eventPage}/qna/`;
const sharedRoom = 'https://datatalks.club/events/series/qna/11111111-2222-4333-8444-555555555555/';
const studio = 'https://datatalks.club/studio/events/1/qna/';
const present = `${room}present/`;
const cardId = '00000000-1111-2222-3333-444444444444';
const eventKey = `card:${cardId}`;
const slot = { startIso: '2031-02-01T14:00:00.000Z', endIso: '2031-02-01T15:00:00.000Z', timeZone: 'Europe/Berlin' };

function eventCard(links: Array<{ name: string; url: string }>, extra: Record<string, unknown> = {}): Card {
  return {
    id: cardId, title: 'Live Q&A', status: 'active', stage: 'announced', cardLinks: links,
    eventTime: {
      eventKey, ...slot, durationMinutes: 60, googleEventIds: { [HOST]: 'evt-host', [HOLD_ORGANIZER]: 'evt-org' },
      sync: 'synced', syncStartedAt: '2031-01-01T00:00:00.000Z', zoomUrl, status: 'approved',
    },
    ...extra,
  } as unknown as Card;
}

/** The host's private copy as DataOps wrote it: the invitation's description, its own calendar as the only attendee. */
function liveCopy(description: string, extra: Partial<LiveGoogleEvent> = {}): LiveGoogleEvent {
  return {
    id: 'evt-host', status: 'confirmed', iCalUID: holdEventUid(eventKey), summary: 'Live Q&A',
    description, location: zoomUrl, organizer: { email: HOLD_ORGANIZER }, attendees: [{ email: HOST }], visibility: 'private', ...extra,
  };
}

describe('Q&A links of a Card for the host calendar copy', () => {
  it('an event room: presentation mode is derived from the room and the saved host view is kept', () => {
    assert.deepEqual(cardHostQnaLinks(eventCard([{ name: 'Q&A', url: room }, { name: 'Q&A host view', url: studio }])),
      { url: room, hostViewUrl: studio, presentUrl: present });
  });

  it('a shared cohort room: presentation mode comes from the Event page, which resolves the room the audience is in', () => {
    assert.deepEqual(cardHostQnaLinks(eventCard([
      { name: 'Event page', url: eventPage }, { name: 'Course Q&A', url: sharedRoom }, { name: 'Course Q&A host view', url: studio },
    ])), { url: sharedRoom, hostViewUrl: studio, presentUrl: `${eventPage}/qna/present/` });
  });

  it('the Event page may be the public URL of the Card listing', () => {
    const card = eventCard([{ name: 'Q&A', url: sharedRoom }], { publicSite: { publicId: 1, publicUrl: eventPage } });
    assert.equal(cardHostQnaLinks(card)?.presentUrl, `${eventPage}/qna/present/`);
  });

  it('a Card from before the cutover keeps its retired room and the present link saved with it', () => {
    const legacyPresent = 'https://qna.dtcdev.click/admin/rooms/01FIXTUREROOM0000000000000/present';
    assert.deepEqual(cardHostQnaLinks(eventCard([
      { name: 'Q&A', url: 'https://qna.dtcdev.click/r/podcast-fixture' }, { name: 'Q&A host view', url: legacyPresent },
    ])), { url: 'https://qna.dtcdev.click/r/podcast-fixture', presentUrl: legacyPresent });
    assert.deepEqual(cardHostQnaLinks(eventCard([], {
      qna: { roomId: '01FIXTUREROOM0000000000000', slug: 's', url: 'https://qna.dtcdev.click/r/podcast-fixture-d548d36a', presentUrl: legacyPresent, createdAt: '2026-01-01T00:00:00.000Z' },
    })), { url: 'https://qna.dtcdev.click/r/podcast-fixture-d548d36a', presentUrl: legacyPresent });
  });

  it('a native Card ignores the retired room it still carries', () => {
    const stale = eventCard([
      { name: 'Event page', url: eventPage },
      { name: 'Q&A', url: 'https://qna.dtcdev.click/r/podcast-fixture' }, { name: 'Q&A host view', url: 'https://qna.dtcdev.click/admin/rooms/01FIXTUREROOM0000000000000/present' },
    ], { qna: { roomId: '01FIXTUREROOM0000000000000', slug: 's', url: 'https://qna.dtcdev.click/r/podcast-fixture', presentUrl: 'https://qna.dtcdev.click/admin/rooms/01FIXTUREROOM0000000000000/present', createdAt: '2026-01-01T00:00:00.000Z' } });
    assert.equal(cardHostQnaLinks(stale), undefined);
    assert.deepEqual(cardHostQnaLinks({ ...stale, cardLinks: [{ name: 'Q&A', url: room }] }), { url: room, presentUrl: present });
  });

  it('only a clean HTTPS link goes on a calendar line, and a host view is trusted only on datatalks.club', () => {
    assert.equal(cardHostQnaLinks(eventCard([{ name: 'Q&A', url: '' }])), undefined);
    assert.equal(cardHostQnaLinks(eventCard([{ name: 'Q&A', url: 'javascript:alert(1)' }])), undefined);
    assert.equal(cardHostQnaLinks(eventCard([{ name: 'Q&A', url: `${room}\nEnd Stream: https://evil.example` }])), undefined);
    assert.deepEqual(cardHostQnaLinks(eventCard([{ name: 'Q&A', url: sharedRoom }, { name: 'Q&A host view', url: 'https://evil.example/qna' }])),
      { url: sharedRoom });
  });

  it('a Card with an Event page and no Q&A link takes the room the website reports for that event', async () => {
    const card = eventCard([{ name: 'Event page', url: eventPage }]);
    let asked: number[] = [];
    const siteEvent = async (publicId: number) => { asked.push(publicId); return { qna_url: sharedRoom, qna_shared: true }; };
    assert.deepEqual(await resolveHostQnaLinks(card, { siteEvent }), { url: sharedRoom, presentUrl: `${eventPage}/qna/present/` });
    assert.deepEqual(asked, [1]);
    // Another event's room is shared only when the website says so.
    assert.equal(await resolveHostQnaLinks(card, { siteEvent: async () => ({ qna_url: 'https://datatalks.club/events/2/another-event/qna/' }) }), undefined);
    assert.equal(await resolveHostQnaLinks(card, { siteEvent: async () => ({ qna_url: null }) }), undefined);
    assert.equal(await resolveHostQnaLinks(card, { siteEvent: async () => { throw new Error('website down'); } }), undefined);
    // A Card with its own links never asks the website.
    asked = [];
    assert.deepEqual(await resolveHostQnaLinks(eventCard([{ name: 'Q&A', url: room }]), { siteEvent }), { url: room, presentUrl: present });
    assert.deepEqual(asked, []);
  });

  it('what the copy shows changes with the Q&A links and the Event page, and with nothing else', () => {
    const before = eventCard([{ name: 'Event page', url: eventPage }, { name: 'Youtube', url: '' }]);
    assert.equal(hostQnaSource(before), hostQnaSource({ ...before, title: 'Renamed', cardLinks: [...before.cardLinks!, { name: 'Transcription', url: '' }] }));
    assert.notEqual(hostQnaSource(before), hostQnaSource({ ...before, cardLinks: [...before.cardLinks!, { name: 'Q&A', url: room }] }));
    assert.notEqual(hostQnaSource(before), hostQnaSource(eventCard([{ name: 'Event page', url: 'https://datatalks.club/events/1/renamed' }])));
  });
});

describe('the host copy description', () => {
  const guestDescription = `Zoom link: ${zoomUrl}\n\nPodcast document: ${DOC}`;

  it('the host lines sit right after the Zoom link, in their calendar order, on the host calendar only', () => {
    const links = { zoomUrl, streamUrl: 'https://datatalks.club/host/streams/00000000-1111-2222-3333-444444444444/', qna: { url: sharedRoom, hostViewUrl: studio, presentUrl: `${eventPage}/qna/present/` } };
    assert.deepEqual(hostCopyLines(links), [
      'End Stream: https://datatalks.club/host/streams/00000000-1111-2222-3333-444444444444/',
      `Q&A: ${sharedRoom}`, `Q&A host view: ${studio}`, `Q&A presentation: ${eventPage}/qna/present/`,
    ]);
    assert.equal(privateHostDescription(guestDescription, HOST, [{ email: HOST.toUpperCase() }], links), [
      `Zoom link: ${zoomUrl}`, '', ...hostCopyLines(links), '', `Podcast document: ${DOC}`,
    ].join('\n'));
    // The organizer invitation, another personal calendar and a copy with a guest never carry them.
    assert.equal(privateHostDescription(guestDescription, HOLD_ORGANIZER, [{ email: HOST }], links), undefined);
    assert.equal(privateHostDescription(guestDescription, 'producer@example.test', [{ email: 'producer@example.test' }], links), undefined);
    assert.equal(privateHostDescription(guestDescription, HOST, [{ email: HOST }, { email: 'guest@example.test' }], links), undefined);
  });

  it('without a Zoom line to follow, the host lines close the description as one block', () => {
    const stream = 'Stream: https://www.youtube.com/datatalksclub';
    assert.equal(privateHostDescription(stream, HOST, [{ email: HOST }], { qna: { url: room, presentUrl: present } }),
      `${stream}\n\nQ&A: ${room}\nQ&A presentation: ${present}`);
    assert.equal(privateHostDescription(stream, HOST, [{ email: HOST }], { zoomUrl, qna: { url: room, presentUrl: present } }),
      `${stream}\n\nZoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A presentation: ${present}`);
  });

  it('without its host lines the copy is the guest description again', () => {
    const withHost = privateHostDescription(guestDescription, HOST, [{ email: HOST }], { zoomUrl, qna: { url: room, presentUrl: present } })!;
    assert.equal(withoutHostCopyLines(withHost), guestDescription);
  });

  it('the plan refuses a copy DataOps did not write and a Card without host links', () => {
    const card = eventCard([{ name: 'Q&A', url: room }]);
    assert.deepEqual(hostCopyPlan(card, liveCopy(guestDescription, { iCalUID: 'someone-elses-event@google.com' })), { skip: 'not a copy DataOps wrote for this Card' });
    assert.deepEqual(hostCopyPlan(eventCard([]), liveCopy(guestDescription)), { skip: 'the Card carries no host links' });
  });

  it("a copy its guests read too gets the host lines on an entry of the host's own, never on itself", () => {
    const card = eventCard([{ name: 'Q&A', url: room }]);
    const shared = (extra: Partial<LiveGoogleEvent> = {}) =>
      liveCopy(guestDescription, { attendees: [{ email: HOST }, { email: 'guest@example.test' }], ...extra });
    assert.deepEqual(hostCopyPlan(card, shared()), {
      target: 'entry',
      entry: {
        summary: `Live Q&A${HOST_ENTRY_TITLE_SUFFIX}`,
        description: `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A presentation: ${present}\n\nPodcast document: ${DOC}`,
        start: { dateTime: slot.startIso, timeZone: slot.timeZone }, end: { dateTime: slot.endIso, timeZone: slot.timeZone },
      },
      links: { url: room, presentUrl: present },
    });
    // The entry follows the invitation's title and time, as the host's calendar shows them.
    const movedPlan = hostCopyPlan(card, shared({
      summary: 'Live Q&A, moved',
      start: { dateTime: '2031-02-03T16:00:00.000Z', timeZone: slot.timeZone }, end: { dateTime: '2031-02-03T17:00:00.000Z', timeZone: slot.timeZone },
    }));
    assert.equal(movedPlan.target, 'entry');
    assert.equal(movedPlan.target === 'entry' ? movedPlan.entry.summary : '', `Live Q&A, moved${HOST_ENTRY_TITLE_SUFFIX}`);
    assert.equal(movedPlan.target === 'entry' ? movedPlan.entry.start.dateTime : '', '2031-02-03T16:00:00.000Z');
    // A past event gets none; with no host line left, an entry written earlier goes.
    assert.deepEqual(hostCopyPlan(card, shared(), undefined, new Date('2031-06-01')), { skip: 'the invitation is shared with its guests and the event has ended' });
    assert.deepEqual(hostCopyPlan(eventCard([]), shared()), { target: 'remove' });
  });

  it('the host entry is rewritten for a different title, time, text, visibility or reminder only', () => {
    const body = {
      summary: `Live Q&A${HOST_ENTRY_TITLE_SUFFIX}`, description: `Zoom link: ${zoomUrl}\n\nQ&A: ${room}`,
      start: { dateTime: slot.startIso, timeZone: slot.timeZone }, end: { dateTime: slot.endIso, timeZone: slot.timeZone },
    };
    const current: LiveGoogleEvent = {
      id: 'entry', summary: body.summary, description: `${body.description}\r\n`, visibility: 'private',
      reminders: { useDefault: false, overrides: [] }, start: body.start, end: body.end,
    };
    assert.equal(hostEntryPatch(current, body), undefined);
    assert.deepEqual(hostEntryPatch({ ...current, reminders: undefined }, body), {
      description: body.description, visibility: 'private', reminders: { useDefault: false, overrides: [] },
    });
    assert.deepEqual(hostEntryPatch({ ...current, summary: 'Live Q&A', visibility: 'default' }, body), {
      description: body.description, visibility: 'private', summary: body.summary,
    });
    assert.deepEqual(hostEntryPatch({ ...current, end: { dateTime: '2031-02-01T16:30:00.000Z', timeZone: slot.timeZone } }, body), {
      description: body.description, visibility: 'private', end: body.end,
    });
  });

  it("an event the Event lifecycle owns is known by its Card's Google identity too", () => {
    const card = eventCard([{ name: 'Q&A', url: room }], { eventTime: { ...eventCard([]).eventTime!, eventKey: 'hold_00000000-1111-2222-3333-444444444444' } });
    const plan = hostCopyPlan(card, liveCopy('Zoom link: x', { iCalUID: holdEventUid(eventKey) }));
    assert.equal('skip' in plan ? plan.skip : '', '');
  });

  it('a proposed event takes the Q&A links but not End Stream, which waits for approval', () => {
    const livestream = { mode: 'auto', privacy: 'public', updatedAt: '2031-01-01T00:00:00Z', updatedBy: 'fixture' };
    const proposed = eventCard([{ name: 'Q&A', url: room }], { livestream });
    (proposed.eventTime as { status?: string }).status = 'proposed';
    assert.equal(hostCopyPlan(proposed, liveCopy(guestDescription))?.description.includes('End Stream'), false);
    assert.match((hostCopyPlan(proposed, liveCopy(guestDescription)) as { description: string }).description, new RegExp(`^Zoom link: .*\\n\\nQ&A: ${room}`));
    assert.equal((hostCopyPlan({ ...proposed, eventTime: { ...proposed.eventTime!, status: 'approved' } }, liveCopy(guestDescription)) as { description: string }).description.includes('End Stream'), true);
  });

  it('the host calendar entry is the invitation\'s or the listing\'s, never one marked gone', () => {
    assert.equal(hostCopyEventId(eventCard([])), 'evt-host');
    assert.equal(hostCopyEventId({ eventTime: { eventKey, ...slot, durationMinutes: 60, googleEventIds: {}, sync: 'synced', syncStartedAt: '', listing: { eventKey, googleEventIds: { [HOST]: 'listing-copy' } } } } as unknown as Card), 'listing-copy');
    assert.equal(hostCopyEventId({ calendarInvites: [{ eventId: 'stale', calendar: HOST, staleAt: '2031-01-01T00:00:00Z' }, { eventId: 'live', calendar: HOST }] }), 'live');
    assert.equal(hostCopyEventId({ calendarInvites: [{ eventId: 'x', calendar: HOLD_ORGANIZER }] }), undefined);
  });
});

describe('bringing the host copy up to date', () => {
  before(() => { installOwnerAvailabilityFixture(); });

  /** An invitation DataOps wrote before the Card had its Q&A links, on the fake Google. */
  async function writtenInvite(card: Card, google: ReturnType<typeof holdGoogleProvider>, key = eventKey) {
    const calendar: HoldGoogleDeps = { credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl };
    const invite = buildGuestInvite({ eventKey: key, eventType: 'podcast', title: 'Live Q&A', zoomUrl, documentUrl: DOC, guests: [], ...slot }, [HOST]);
    const written = await writeGuestInvite(invite, {}, calendar);
    assert.equal(written.state, 'synced');
    const eventTime = { ...card.eventTime!, eventKey: key, googleEventIds: written.eventIds };
    return { calendar, card: { ...card, id: key.replace(':', '-'), eventTime } as Card, eventIds: written.eventIds };
  }
  const writes = (google: ReturnType<typeof holdGoogleProvider>) =>
    google.calls.filter(call => call.method !== 'GET' && call.url.hostname === 'www.googleapis.com');

  it('the Q&A links reach the private copy only, once, silently, and are read back', async () => {
    const google = holdGoogleProvider();
    const { calendar, card, eventIds } = await writtenInvite(eventCard([{ name: 'Podcast document', url: DOC }]), google);
    const written = writes(google).length;
    const withQna = { ...card, cardLinks: [{ name: 'Q&A', url: room }, { name: 'Q&A host view', url: studio }] } as Card;
    const deps = { calendar };

    const preview = await previewCardHostCopy(withQna, deps);
    assert.equal(preview.state, 'planned');
    assert.equal(writes(google).length, written, 'a preview writes nothing');

    const before = writes(google).length;
    const synced = await syncCardHostCopy(withQna, deps);
    assert.equal(synced.state, 'synced');
    assert.equal(synced.state === 'synced' && synced.changed, true);
    const copy = google.events.get(HOST)!.get(eventIds[HOST])!;
    assert.equal(copy.description, `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A host view: ${studio}\nQ&A presentation: ${present}\n\nPodcast document: ${DOC}`);
    assert.equal(copy.visibility, 'private');
    assert.deepEqual(copy.attendees, [{ email: HOST }]);
    const patchWrites = writes(google).slice(before);
    assert.equal(patchWrites.length, 1);
    assert.equal(patchWrites[0].method, 'PATCH');
    assert.equal(patchWrites[0].url.pathname, `/calendar/v3/calendars/${encodeURIComponent(HOST)}/events/${eventIds[HOST]}`);
    assert.equal(patchWrites[0].url.searchParams.get('sendUpdates'), 'none');
    // The organizer invitation is the guest description, without the host lines.
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(eventIds[HOLD_ORGANIZER])!;
    assert.equal(organizer.description, `Zoom link: ${zoomUrl}\n\nPodcast document: ${DOC}`);
    for (const call of writes(google)) assert.ok(!JSON.stringify(call.body).includes(room) || call.url.pathname.includes(encodeURIComponent(HOST)));

    const settled = writes(google).length;
    assert.deepEqual(await syncCardHostCopy(withQna, deps), {
      state: 'synced', eventId: eventIds[HOST], changed: false, description: copy.description, links: synced.state === 'synced' ? synced.links : undefined, where: 'copy',
    });
    assert.equal(writes(google).length, settled, 'an up-to-date copy is not written again');
    assert.equal((await previewCardHostCopy(withQna, deps)).state, 'current');
  });

  /** An invitation with a guest, as Google shows it on the host's calendar: that copy carries the guest too. */
  async function sharedInvite(card: Card, google: ReturnType<typeof holdGoogleProvider>, key = eventKey) {
    const written = await writtenInvite(card, google, key);
    google.events.get(HOST)!.get(written.eventIds[HOST])!.attendees.push({ email: 'guest@example.test' });
    return written;
  }
  const hostEntry = (google: ReturnType<typeof holdGoogleProvider>, id: string) =>
    [...google.events.get(HOST)!.values()].find(event => event.iCalUID === hostEntryUid(id))!;
  /** The host calendar as a connection reads it: the selected connection is Orin's; `host-calendar` is the host's own. */
  const asHost = (calendar: HoldGoogleDeps): HoldGoogleDeps => ({ ...calendar, connectionId: 'host-calendar' });
  const remindersOf = async (connection: HoldGoogleDeps, eventId: string) => {
    const seen = await fetchGoogleEvent(eventId, HOST, connection);
    assert.equal(seen.state, 'ok');
    return seen.state === 'ok' ? seen.event.reminders?.useDefault : undefined;
  };
  const entryDescription = `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A presentation: ${present}\n\nPodcast document: ${DOC}`;

  it("an invitation its guests read gets a private entry of the host's own beside it, once, silently", async () => {
    const google = holdGoogleProvider();
    const { calendar, card, eventIds } = await sharedInvite(eventCard([{ name: 'Podcast document', url: DOC }]), google);
    const withQna = { ...card, cardLinks: [{ name: 'Podcast document', url: DOC }, { name: 'Q&A', url: room }] } as Card;
    const deps = { calendar };
    const before = writes(google).length;

    const preview = await previewCardHostCopy(withQna, deps);
    assert.deepEqual([preview.state, preview.where, preview.eventId, preview.changed], ['planned', 'entry', '', true]);
    assert.equal(writes(google).length, before, 'a preview writes nothing');

    const synced = await syncCardHostCopy(withQna, deps);
    assert.equal(synced.state, 'synced');
    assert.equal(synced.state === 'synced' && synced.where, 'entry');
    const entry = hostEntry(google, card.id);
    assert.equal(synced.eventId, entry.id);
    assert.equal(entry.summary, `Live Q&A${HOST_ENTRY_TITLE_SUFFIX}`);
    assert.equal(entry.description, entryDescription);
    assert.deepEqual(
      [entry.visibility, entry.organizer.email, entry.attendees, entry.guestsCanModify],
      ['private', HOST, [{ email: HOST }], false],
    );
    // The entry covers the invitation's block on the host's calendar, the five-minute lead included.
    assert.deepEqual([entry.start, entry.end], [
      { dateTime: '2031-02-01T13:55:00.000Z', timeZone: slot.timeZone }, { dateTime: slot.endIso, timeZone: slot.timeZone },
    ]);
    // The import names reminders off. They are the importing account's own: the host's calendar keeps its defaults.
    assert.equal(await remindersOf(calendar, entry.id), false);
    assert.equal(await remindersOf(asHost(calendar), entry.id), true);
    const entryWrites = writes(google).slice(before);
    assert.deepEqual(entryWrites.map(call => [call.method, call.url.pathname, call.url.searchParams.get('sendUpdates')]), [
      ['POST', `/calendar/v3/calendars/${encodeURIComponent(HOST)}/events/import`, null],
    ]);
    // The invitation on the host's calendar and its organizer copy read the guest description as before.
    for (const calendarId of [HOST, HOLD_ORGANIZER]) {
      assert.equal(google.events.get(calendarId)!.get(eventIds[calendarId])!.description, `Zoom link: ${zoomUrl}\n\nPodcast document: ${DOC}`);
    }
    assert.equal(google.events.get(HOST)!.get(eventIds[HOST])!.attendees.some((attendee: { email: string }) => attendee.email === 'guest@example.test'), true);

    const settled = writes(google).length;
    assert.deepEqual(await syncCardHostCopy(withQna, deps), {
      state: 'synced', eventId: entry.id, changed: false, description: entry.description, links: synced.links, where: 'entry',
    });
    assert.equal((await previewCardHostCopy(withQna, deps)).state, 'current');
    assert.equal(writes(google).length, settled, 'an up-to-date entry is not written again');
  });

  it("the host's own entry is written through the host's own connection, where its reminders are the host's to turn off", async () => {
    const google = holdGoogleProvider();
    const { calendar, card } = await sharedInvite(eventCard([{ name: 'Q&A', url: room }, { name: 'Podcast document', url: DOC }]), google);
    const minted = () => google.calls.filter(call => call.url.pathname === '/api/agent/token').map(call => call.body?.connection_id);
    // The broker lists no connection of the host's: the entry goes through the selected one.
    assert.equal(await hostOwnConnection(calendar), undefined);
    const selected = minted().length;
    assert.equal((await syncCardHostCopy(card, { calendar })).state, 'synced');
    assert.deepEqual([...new Set(minted().slice(selected))], ['orin-calendar']);
    const entry = hostEntry(google, card.id);

    // The host's connection holds event scopes alone, as the broker's Google Calendar preset grants them.
    google.state.connections = [{
      connection_id: 'host-calendar', provider: 'google', agent: 'personal-scheduler', operations: ['use'], status: 'connected',
      verified_account_id: HOST.toUpperCase(), scopes: [
        'https://www.googleapis.com/auth/calendar.events.owned', 'https://www.googleapis.com/auth/calendar.freebusy', 'https://www.googleapis.com/auth/userinfo.email',
      ],
    }];
    const own = await hostOwnConnection(calendar);
    assert.equal(own?.connectionId, 'host-calendar');
    // Written through the selected connection, the entry leaves the host's reminders on; through the host's own connection they turn off.
    assert.equal(await remindersOf(asHost(calendar), entry.id), true);
    let before = minted().length;
    const settled = await syncCardHostCopy(card, { calendar, own: async () => own });
    assert.deepEqual([settled.state, settled.state === 'synced' && settled.changed, settled.state === 'synced' && settled.where], ['synced', true, 'entry']);
    assert.deepEqual(minted().slice(before), ['orin-calendar', 'host-calendar', 'host-calendar']);
    assert.equal(await remindersOf(asHost(calendar), entry.id), false);
    before = minted().length;
    const again = await syncCardHostCopy(card, { calendar, own: async () => own });
    assert.equal(again.state === 'synced' && again.changed, false, 'an entry whose reminders are off is not written again');
    assert.deepEqual(minted().slice(before), ['orin-calendar', 'host-calendar']);

    // A moved invitation moves the entry through the host's own connection; the invitation is still read through the selected one.
    const invitation = google.events.get(HOST)!.get(card.eventTime!.googleEventIds[HOST])!;
    Object.assign(invitation, { start: { dateTime: '2031-02-03T16:00:00.000Z', timeZone: slot.timeZone }, end: { dateTime: '2031-02-03T17:00:00.000Z', timeZone: slot.timeZone } });
    const moved = { ...card, eventTime: { ...card.eventTime!, startIso: '2031-02-03T16:00:00.000Z', endIso: '2031-02-03T17:00:00.000Z' } } as Card;
    before = minted().length;
    const synced = await syncCardHostCopy(moved, { calendar, own: async () => own });
    assert.equal(synced.state === 'synced' && synced.changed, true);
    assert.deepEqual(minted().slice(before), ['orin-calendar', 'host-calendar', 'host-calendar']);
    assert.equal(hostEntry(google, card.id).start.dateTime, '2031-02-03T16:00:00.000Z');

    // A connection of the host's that Google answers with another account steps aside: the entry is still written.
    // Like the host's own it holds event scopes alone, so its account comes from OAuth's userinfo.
    google.state.eventScopesAlone.add('another-calendar');
    const refused = { ...calendar, connectionId: 'another-calendar' };
    assert.equal((await syncCardHostCopy(moved, { calendar, own: async () => refused })).state, 'synced');
    Object.assign(invitation, { start: { dateTime: '2031-02-04T16:00:00.000Z', timeZone: slot.timeZone }, end: { dateTime: '2031-02-04T17:00:00.000Z', timeZone: slot.timeZone } });
    const movedAgain = { ...moved, eventTime: { ...moved.eventTime!, startIso: '2031-02-04T16:00:00.000Z', endIso: '2031-02-04T17:00:00.000Z' } } as Card;
    const fallback = minted().length;
    assert.equal((await syncCardHostCopy(movedAgain, { calendar, own: async () => refused })).state, 'synced');
    assert.deepEqual(minted().slice(fallback), ['orin-calendar', 'another-calendar', 'another-calendar', 'orin-calendar', 'orin-calendar']);
    assert.equal(hostEntry(google, card.id).start.dateTime, '2031-02-04T16:00:00.000Z');
  });

  it('the entry follows its invitation, and goes with its last host link or a released invitation', async () => {
    const google = holdGoogleProvider();
    const { calendar, card } = await sharedInvite(eventCard([{ name: 'Q&A', url: room }, { name: 'Podcast document', url: DOC }]), google);
    await syncCardHostCopy(card, { calendar });
    const entry = hostEntry(google, card.id);
    const before = writes(google).length;

    // The invitation moved and was renamed on Google; the Card followed it.
    const invitation = google.events.get(HOST)!.get(card.eventTime!.googleEventIds[HOST])!;
    Object.assign(invitation, {
      summary: 'Live Q&A, moved', start: { dateTime: '2031-02-03T16:00:00.000Z', timeZone: slot.timeZone }, end: { dateTime: '2031-02-03T17:00:00.000Z', timeZone: slot.timeZone },
    });
    const moved = { ...card, eventTime: { ...card.eventTime!, startIso: '2031-02-03T16:00:00.000Z', endIso: '2031-02-03T17:00:00.000Z' } } as Card;
    assert.equal((await previewCardHostCopy(moved, { calendar })).state, 'planned');
    const synced = await syncCardHostCopy(moved, { calendar });
    assert.equal(synced.state === 'synced' && synced.changed, true);
    const movedEntry = hostEntry(google, card.id);
    assert.deepEqual([movedEntry.summary, movedEntry.start.dateTime, movedEntry.end.dateTime], ['Live Q&A, moved (host links)', '2031-02-03T16:00:00.000Z', '2031-02-03T17:00:00.000Z']);
    assert.equal(writes(google).length - before, 1, 'one silent write moves the entry');

    // A rescheduled Card write brings the entry along in the same write.
    const never = { send: () => { throw new Error('the database must not be reached'); } } as unknown as DynamoDBDocumentClient;
    assert.equal(await syncHostCopyAfterInviteWrite(never, card.id, calendar), null, 'a failed sync never fails the invitation write');

    // The Q&A link is gone and the Card was never approved for End Stream: nothing is left to show.
    const withoutLinks = { ...moved, cardLinks: [{ name: 'Podcast document', url: DOC }] } as Card;
    assert.deepEqual(await previewCardHostCopy(withoutLinks, { calendar }), { state: 'removal', eventId: entry.id });
    assert.deepEqual(await syncCardHostCopy(withoutLinks, { calendar }), { state: 'removed', eventId: entry.id });
    assert.equal(hostEntry(google, card.id), undefined);
    assert.deepEqual(await syncCardHostCopy(withoutLinks, { calendar }), { state: 'skipped', reason: 'the Card carries no host links' });

    // An invitation released on Google takes its entry along.
    await syncCardHostCopy(moved, { calendar });
    assert.ok(hostEntry(google, card.id));
    const removal = writes(google).length;
    const recreated = hostEntry(google, card.id).id;
    assert.deepEqual(await removeCardHostEntry(card.id, calendar), { state: 'removed', eventId: recreated });
    assert.equal(writes(google).slice(removal)[0].method, 'DELETE');
    assert.equal(writes(google).slice(removal)[0].url.searchParams.get('sendUpdates'), 'none');
    assert.deepEqual(await removeCardHostEntry(card.id, calendar), { state: 'skipped', reason: 'the Card has no host entry of its own' });
  });

  it('a dry run reports every copy and writes nothing; the real run changes only what is stale', async () => {
    const google = holdGoogleProvider();
    const first = await writtenInvite(eventCard([{ name: 'Podcast document', url: DOC }]), google, 'card:first');
    const second = await writtenInvite(eventCard([{ name: 'Q&A', url: room }, { name: 'Podcast document', url: DOC }]), google, 'card:second');
    const cards = [first.card, second.card, eventCard([])];
    const before = writes(google).length;
    const dry = await syncHostCopies(cards, { calendar: first.calendar }, { dryRun: true });
    assert.equal(writes(google).length, before);
    // The first Card carries no host link, the third has no copy Google still holds.
    assert.deepEqual([dry.cards, dry.changed, dry.current, dry.skipped, dry.deferred], [3, 1, 0, 1, 1]);
    const rows = new Map(dry.rows.map(row => [row.cardId, row]));
    assert.deepEqual([...rows.keys()].sort(), [first.card.id, second.card.id, cardId].sort());
    assert.equal(dry.cards, rows.size);
    assert.deepEqual(rows.get(first.card.id), { cardId: 'card-first', title: 'Live Q&A', startIso: slot.startIso, state: 'skipped', reason: 'the Card carries no host links' });
    assert.equal(rows.get(second.card.id)?.links?.presentUrl, present);
    assert.deepEqual([rows.get(cardId)?.state, rows.get(cardId)?.reason], ['deferred', 'the Google event is gone']);
    // The same Card after its links were saved on it is already current.
    await syncHostCopies([second.card], { calendar: first.calendar }, { dryRun: false });
    const after = writes(google).length;
    assert.equal(after - before, 1);
    assert.equal((await syncHostCopies([second.card], { calendar: first.calendar })).current, 1);
    assert.equal(writes(google).length, after);
  });

  it('a copy Google no longer has is reported, never recreated', async () => {
    const google = holdGoogleProvider();
    const { calendar, card, eventIds } = await writtenInvite(eventCard([{ name: 'Q&A', url: room }]), google);
    google.events.get(HOST)!.delete(eventIds[HOST]);
    const before = writes(google).length;
    assert.deepEqual(await syncCardHostCopy(card, { calendar }), { state: 'deferred', eventId: eventIds[HOST], reason: 'the Google event is gone' });
    assert.equal(writes(google).length, before);
  });

  it('a Card write that changes nothing the copy shows leaves the calendar alone', async () => {
    const never = { send: () => { throw new Error('the database must not be reached'); } } as unknown as DynamoDBDocumentClient;
    const card = eventCard([{ name: 'Q&A', url: room }, { name: 'Event page', url: eventPage }]);
    assert.equal(await refreshHostCopyAfterCardWrite(never, card, { ...card, title: 'Renamed' }), null);
    const uninvited = eventCard([{ name: 'Event page', url: eventPage }], { eventTime: { eventKey, ...slot, durationMinutes: 60, googleEventIds: {}, sync: 'synced', syncStartedAt: '' } });
    assert.equal(await refreshHostCopyAfterCardWrite(never, uninvited, { ...uninvited, cardLinks: [{ name: 'Event page', url: eventPage }, { name: 'Q&A', url: room }] }), null, 'no host calendar entry');
    const ended = eventCard([{ name: 'Event page', url: eventPage }], { eventTime: { eventKey, startIso: '2020-02-01T14:00:00.000Z', endIso: '2020-02-01T15:00:00.000Z', timeZone: 'Europe/Berlin', durationMinutes: 60, googleEventIds: { [HOST]: 'evt-host' }, sync: 'synced', syncStartedAt: '' } });
    assert.equal(await refreshHostCopyAfterCardWrite(never, ended, { ...ended, cardLinks: [{ name: 'Event page', url: eventPage }, { name: 'Q&A', url: room }] }), null, 'a past event');
  });
});

describe('host copy routes', () => {
  let client: DynamoDBDocumentClient;
  let google: ReturnType<typeof holdGoogleProvider>;
  let templateId: string;
  let n = 0;
  const call = (httpMethod: string, path: string, body?: unknown) =>
    handler({ httpMethod, path, body: body === undefined ? null : JSON.stringify(body), headers: { 'x-user-id': 'test-operator' }, queryStringParameters: {} });

  before(async () => {
    installOwnerAvailabilityFixture();
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-calendar' }, 'test-operator');
    templateId = (await createTemplate(client, { name: 'Webinar', type: 'webinar', eventPolicy: policy('webinar'), taskDefinitions: [] })).id;
  });
  after(async () => {
    setCalendarHoldGoogleDepsForTests({});
    await stopLocal();
  });

  /** A Card whose invitation DataOps wrote, with the fake Google behind the calendar connection. */
  async function invitedCard(links: Array<{ name: string; url: string }>, shared = false) {
    n++;
    google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    const card = await createCard(client, {
      ...templateLink({ id: templateId, version: 1 } as any), title: `Live Q&A ${n}`, anchorDate: `2031-02-${String(n).padStart(2, '0')}`, cardLinks: links,
    });
    const invite = buildGuestInvite({ eventKey: `card:${card.id}`, title: card.title || 'Live Q&A', zoomUrl, documentUrl: DOC, guests: [], ...slot }, [HOST]);
    const written = await writeGuestInvite(invite, {}, { credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    assert.equal(written.state, 'synced');
    // A guest's invitation as Google shows it on the host's calendar: that copy carries the guest too.
    if (shared) google.events.get(HOST)!.get(written.eventIds[HOST])!.attendees.push({ email: 'guest@example.test' });
    const eventTime = { eventKey: `card:${card.id}`, ...slot, durationMinutes: 60, googleEventIds: written.eventIds, sync: 'synced' as const, syncStartedAt: new Date().toISOString(), zoomUrl };
    return { card: await updateCardAdditive(client, card, () => ({ eventTime })), eventIds: written.eventIds };
  }
  const copyDescription = (eventIds: Record<string, string>) => google.events.get(HOST)!.get(eventIds[HOST])!.description;
  const guestDescription = `Zoom link: ${zoomUrl}\n\nEvent document: ${DOC}`;

  it('GET previews and POST rewrites the host copy of one Card', async () => {
    const { card, eventIds } = await invitedCard([{ name: 'Podcast document', url: DOC }]);
    const withQna = await updateCardAdditive(client, card, current => ({ cardLinks: [...(current.cardLinks || []), { name: 'Q&A', url: room }, { name: 'Q&A host view', url: studio }] }));
    const path = `/api/cards/${card.id}/host-copy`;

    const preview = JSON.parse((await call('GET', path)).body);
    assert.equal(preview.state, 'planned');
    assert.equal(preview.links.presentUrl, present);
    assert.equal(copyDescription(eventIds), guestDescription);
    assert.equal(JSON.parse((await call('POST', path, { dryRun: true })).body).state, 'planned');
    assert.equal(copyDescription(eventIds), guestDescription);

    const written = JSON.parse((await call('POST', path, {})).body);
    assert.equal(written.state, 'synced');
    assert.equal(written.changed, true);
    assert.equal(copyDescription(eventIds), `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A host view: ${studio}\nQ&A presentation: ${present}\n\nEvent document: ${DOC}`);
    assert.equal(JSON.parse((await call('POST', path, {})).body).changed, false);
    assert.equal((await call('PUT', path, {})).statusCode, 405);
  });

  it('saving a Q&A link on a Card with a host entry updates the copy in the same write', async () => {
    const { card, eventIds } = await invitedCard([{ name: 'Podcast document', url: DOC }]);
    const links = [{ name: 'Event document', url: DOC }, { name: 'Q&A', url: room }];
    const response = await call('PUT', `/api/cards/${card.id}`, { cardLinks: links, expectedVersion: card.version });
    const saved = JSON.parse(response.body);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(saved.hostCopy?.state, 'synced', response.body);
    assert.equal(saved.hostCopy.changed, true);
    assert.equal(copyDescription(eventIds), `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A presentation: ${present}\n\nEvent document: ${DOC}`);
    // A later write that leaves the Q&A links alone says nothing and writes nothing.
    const renamed = JSON.parse((await call('PUT', `/api/cards/${card.id}`, { cardLinks: links, title: 'Live Q&A renamed', expectedVersion: saved.card.version })).body);
    assert.equal(renamed.hostCopy, undefined);
  });

  it("a Card whose invitation has a guest gets the host's own entry through the same route, and after an invitation write", async () => {
    const { card } = await invitedCard([{ name: 'Event document', url: DOC }, { name: 'Q&A', url: room }], true);
    const path = `/api/cards/${card.id}/host-copy`;
    const preview = JSON.parse((await call('GET', path)).body);
    assert.deepEqual([preview.state, preview.where, preview.eventId], ['planned', 'entry', '']);
    const written = JSON.parse((await call('POST', path, {})).body);
    assert.equal(written.state, 'synced', JSON.stringify(written));
    assert.equal(written.where, 'entry');
    const entry = google.events.get(HOST)!.get(written.eventId)!;
    assert.equal(entry.summary, `${card.title}${HOST_ENTRY_TITLE_SUFFIX}`);
    assert.equal(entry.description, `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A presentation: ${present}\n\nEvent document: ${DOC}`);
    assert.equal(JSON.parse((await call('POST', path, {})).body).changed, false);

    // The invitation written again from the stored Card leaves the entry as it is.
    const outcome = await syncHostCopyAfterInviteWrite(client, card.id, { credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    assert.equal(outcome?.state, 'synced');
    assert.equal(outcome?.changed, false);
    assert.equal(outcome?.where, 'entry');
  });

  it('the sweep plans by default, then rewrites the stale copies', async () => {
    const { eventIds } = await invitedCard([{ name: 'Q&A', url: room }]);
    const path = '/api/calendar-holds/host-copies';
    const plan = JSON.parse((await call('POST', path, { scope: 'all' })).body);
    assert.equal(plan.dryRun, true);
    assert.equal(copyDescription(eventIds), guestDescription);
    const applied = JSON.parse((await call('POST', path, { scope: 'all', dryRun: false })).body);
    assert.equal(applied.dryRun, false);
    assert.ok(applied.changed >= 1);
    assert.equal(copyDescription(eventIds), `Zoom link: ${zoomUrl}\n\nQ&A: ${room}\nQ&A presentation: ${present}\n\nEvent document: ${DOC}`);
    assert.equal(JSON.parse((await call('POST', path, { scope: 'everything' })).body).error, 'scope must be upcoming or all');
    assert.equal(JSON.parse((await call('POST', path, { dryRun: 'yes' })).body).error, 'dryRun must be boolean');
  });
});
