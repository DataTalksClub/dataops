import { createHash } from 'node:crypto';
import {
   after, before, beforeEach, describe, it,
} from 'node:test';
import assert from 'node:assert/strict';
import { DeleteCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { TABLE_CALENDAR, TABLE_CARDS } from '../src/db/tableNames';
import { HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { OWNER_PERSONAL_CALENDAR, OWNER_WORK_EMAIL } from '../src/identity/operatingIdentities';
import {
  EventConflictError,
  EventInputError,
  getEventDetail,
  proposeEvent,
  retryEventOperation,
  setEventEmailSenderForTests,
  updateEvent,
} from '../src/events/service';
import {
  reconcileCardInvitation,
  reconcileCardOperationHash,
  reconcileCardOperationKey,
} from '../src/events/reconcileCard';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { holdGoogleProvider } from './helpers/hold-google';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';

const GUEST = 'dev+reconcile-guest@dtcdev.click';
const MEMBER = 'internal@example.invalid';
const COPY_CALENDAR = 'synthetic-member@example.invalid';
const START_ISO = '2027-02-15T11:30:00.000Z'; // 12:30 Europe/Berlin
const LEAD_START_ISO = '2027-02-15T11:25:00.000Z'; // 12:25 Europe/Berlin (5m lead)
const END_ISO = '2027-02-15T12:30:00.000Z';

let client: DynamoDBDocumentClient;
let google: ReturnType<typeof holdGoogleProvider>;
let templateId: string;
let webinarTemplateId: string;
let canonicalPodcastTemplateId: string;
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let emailsSent = 0;

const deps = (calendarIds?: string[]): HoldGoogleDeps => ({
  credential: 'test-machine',
  connectionId: 'orin-calendar',
  fetchImpl: google.fetchImpl,
  ...(calendarIds ? { calendarIds } : {}),
});

/**
 * Strict silent-PATCH-only Google fixture wrapper: permits ONLY read-only GETs
 * (plus Dapier token exchange) and PATCH calls with `sendUpdates=none`.
 * Any import, create, delete, PUT, or non-silent PATCH fails the test immediately.
 */
function strictSilentPatchOnlyDeps(calendarIds?: string[]): HoldGoogleDeps {
  const inner = google.fetchImpl;
  const guardedFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();
    if (url.pathname !== '/api/agent/token' && method !== 'GET') {
      assert.equal(
        method,
        'PATCH',
        `Expected only silent PATCH on adopted invitation metadata sync, got ${method} ${url.pathname}`,
      );
      assert.notEqual(
        url.pathname.endsWith('/events/import'),
        true,
        `Import is forbidden on adopted invitation metadata sync (${url.pathname})`,
      );
      assert.equal(
        url.searchParams.get('sendUpdates'),
        'none',
        `Expected sendUpdates=none on ${method} ${url.pathname}, got ${url.searchParams.get('sendUpdates')}`,
      );
    }
    return inner(input, init);
  };
  return {
    credential: 'test-machine',
    connectionId: 'orin-calendar',
    fetchImpl: guardedFetch,
    ...(calendarIds ? { calendarIds } : {}),
  };
}

const googleWrites = () =>
  google.calls.filter((call) => call.method !== 'GET' && call.url.pathname !== '/api/agent/token').length;

async function seedCardWithDataOpsInvitation(opts: {
  templateIdOverride?: string;
  copyCalendar?: string;
  title?: string;
  description?: string;
  summary?: string;
  guestStatus?: string;
  organizerEmail?: string;
  copyOrganizerEmail?: string;
  iCalUID?: string;
  copyICalUID?: string;
  location?: string;
  storedZoomUrl?: string;
  startIso?: string;
  attendees?: Array<{ email: string; responseStatus: string; organizer?: boolean; self?: boolean; displayName?: string }>;
  copyAttendees?: Array<{ email: string; responseStatus: string; organizer?: boolean; self?: boolean; displayName?: string }>;
  includePublicCalendar?: boolean;
  includeHistoricalHold?: boolean;
  includeFailedIntake?: boolean;
  archived?: boolean;
} = {}) {
  const copyCal = opts.copyCalendar ?? COPY_CALENDAR;
  const card = await createCard(client, {
    ...templateLink({ id: opts.templateIdOverride ?? templateId, version: 1 } as any),
    title: opts.title ?? 'Synthetic Route Planning Episode',
    anchorDate: '2027-02-15',
    people: ['Synthetic Guest'],
    guestEmails: [GUEST],
    cardLinks: [{ name: 'Podcast document', url: 'https://dataops.example/podcast-docs/sdoc-synthetic' }],
  });

  const eventKey = `card:${card.id}`;
  const eventId = createHash('sha256').update(eventKey).digest('hex');
  const iCalUID = opts.iCalUID ?? `${eventId}@google.com`;
  const googleEventIds: Record<string, string> = {
    [HOLD_ORGANIZER]: eventId,
    [copyCal]: eventId,
    ...(opts.includePublicCalendar ? { [PUBLIC_DTC_EVENTS_CALENDAR]: eventId } : {}),
  };
  const calendarInvites = Object.entries(googleEventIds).map(([calendar, id]) => ({
    calendar,
    eventId: id,
    url: `https://calendar.google.com/calendar/event?eid=${id}`,
    createdAt: '2026-11-24T07:43:30.402Z',
    createdBy: 'orin-user-id',
  }));

  await client.send(
    new UpdateCommand({
      TableName: TABLE_CARDS,
      Key: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}` },
      UpdateExpression:
        'SET eventTime = :time, calendarInvites = :invites, #status = :status' +
        (opts.includeFailedIntake ? ', guestIntake = :intake' : ''),
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':time': {
          eventKey,
          startIso: START_ISO,
          endIso: END_ISO,
          timeZone: 'Europe/Berlin',
          durationMinutes: 60,
          googleEventIds,
          sync: 'synced',
          syncStartedAt: '2026-11-24T07:43:26.913Z',
          ...(opts.storedZoomUrl ? { zoomUrl: opts.storedZoomUrl } : {}),
        },
        ':invites': calendarInvites,
        ':status': opts.archived ? 'archived' : 'active',
        ...(opts.includeFailedIntake
          ? {
              ':intake': {
                status: 'failed',
                taskId: 'guest-intake-synthetic',
                error: 'Historical slot policy failure',
              },
            }
          : {}),
      },
    }),
  );

  if (opts.includeHistoricalHold) {
    await client.send(
      new PutCommand({
        TableName: TABLE_CALENDAR,
        Item: {
          PK: `CALHOLD#hold_hist_${card.id}`,
          SK: `CALHOLD#hold_hist_${card.id}`,
          id: `hold_hist_${card.id}`,
          cardId: card.id,
          status: 'released',
          date: '2027-02-01',
          topic: 'Old tentative slot',
          releaseReason: 'manual',
        },
      }),
    );
  }

  const attendees = opts.attendees ?? [
    { email: MEMBER, responseStatus: 'accepted' },
    { email: GUEST, responseStatus: opts.guestStatus ?? 'accepted' },
  ];

  for (const cal of Object.keys(googleEventIds)) {
    let calMap = google.events.get(cal);
    if (!calMap) {
      calMap = new Map();
      google.events.set(cal, calMap);
    }
    const isOrg = cal === HOLD_ORGANIZER;
    calMap.set(eventId, {
      id: eventId,
      status: 'confirmed',
      iCalUID: isOrg ? iCalUID : (opts.copyICalUID ?? iCalUID),
      summary: opts.summary ?? 'Synthetic Guest at DataTalks.Club Podcast',
      description: opts.description ?? `Zoom link: ${opts.location ?? HOLD_ZOOM_LOCATION}`,
      location: opts.location ?? HOLD_ZOOM_LOCATION,
      organizer: { email: isOrg ? (opts.organizerEmail ?? HOLD_ORGANIZER) : (opts.copyOrganizerEmail ?? opts.organizerEmail ?? HOLD_ORGANIZER) },
      start: { dateTime: opts.startIso ?? LEAD_START_ISO, timeZone: 'Europe/Berlin' },
      end: { dateTime: END_ISO, timeZone: 'Europe/Berlin' },
      attendees: structuredClone(isOrg ? attendees : (opts.copyAttendees ?? attendees)),
    });
  }

  return { card: (await getCardConsistent(client, card.id))!, eventId };
}

describe('reconcileCardInvitation (card:<id> recovery)', () => {
  before(async () => {
    installOwnerAvailabilityFixture();
    checklist = createTaskChecklistFixture();
    configureTaskChecklistStore(checklist.store);
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-calendar' }, 'test-operator');
    templateId = (
      await createTemplate(client, {
        name: 'Podcast',
        type: 'podcast',
        eventPolicy: policy('podcast'),
        taskDefinitions: [],
      })
    ).id;
    const canonicalPodcastPolicy = policy('podcast');
    canonicalPodcastPolicy.guests.requiredEmails = [OWNER_WORK_EMAIL, OWNER_PERSONAL_CALENDAR];
    canonicalPodcastPolicy.zoom = { enabled: true, url: HOLD_ZOOM_LOCATION };
    for (const n of Object.values(canonicalPodcastPolicy.notifications)) n.emails = [];
    canonicalPodcastTemplateId = (
      await createTemplate(client, {
        name: 'Canonical Podcast',
        type: 'podcast',
        eventPolicy: canonicalPodcastPolicy,
        taskDefinitions: [],
      })
    ).id;
    const webinarPolicy = policy('webinar');
    webinarPolicy.description = 'Topic: {topic}\nSpeaker: {guestNames}\nDoc: {documentUrl}';
    webinarPolicy.inviteText = 'Zoom link: {zoomUrl}';
    webinarPolicy.zoom = { enabled: true, url: HOLD_ZOOM_LOCATION };
    for (const n of Object.values(webinarPolicy.notifications)) n.emails = [];
    webinarTemplateId = (
      await createTemplate(client, {
        name: 'Webinar',
        type: 'webinar',
        eventPolicy: webinarPolicy,
        taskDefinitions: [],
      })
    ).id;
    setEventEmailSenderForTests(async () => {
      emailsSent++;
      return { messageId: `synthetic-${emailsSent}` };
    });
  });

  beforeEach(() => {
    google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ ...deps() });
    emailsSent = 0;
  });

  after(async () => {
    setEventEmailSenderForTests(null);
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklist.cleanup();
    await stopLocal();
  });

  it('previews and reconciles a no-owning-hold DataOps-origin invitation idempotently without writing Google or email', async () => {
    const zoomUrl = 'https://us06web.zoom.us/j/12345678901?pwd=synthetic';
    const { card, eventId } = await seedCardWithDataOpsInvitation({
      includeFailedIntake: true,
      location: zoomUrl,
      storedZoomUrl: zoomUrl,
    });

    const beforeShow = await getEventDetail(client, card.id);
    if (beforeShow.event !== null) assert.fail('Card unexpectedly has a lifecycle event');
    assert.equal(beforeShow.listing, null);
    assert.match(beforeShow.nextStep, /event reconcile-card/);

    for (const dryRun of [true, false]) {
      await assert.rejects(proposeEvent(client, card.id, {
        date: '2027-02-15', time: '12:30', dryRun, deps: deps(),
      }), /already has a private guest invitation/);
    }
    assert.deepEqual((await getCardConsistent(client, card.id))!.eventTime, card.eventTime);
    assert.equal(google.calls.length, 0);

    // 1. Preview-first dry run.
    const preview = await reconcileCardInvitation(client, card.id, {
      apply: false,
      actor: 'test-operator',
      deps: deps(),
    });
    assert.equal(preview.mode, 'dry-run');
    assert.equal(preview.dryRun, true);
    assert.equal(preview.written, false);
    assert.equal(preview.alreadyReconciled, false);
    assert.equal(preview.expectedCardVersion, card.version);
    assert.equal(preview.externalWrites.googleCalendar, 0);
    assert.equal(preview.externalWrites.email, 0);
    assert.ok(preview.checks.every((c) => c.ok), `Expected all checks ok, got: ${JSON.stringify(preview.checks)}`);
    assert.equal(preview.historicalRecords.length, 1);
    assert.equal(googleWrites(), 0);
    assert.equal(emailsSent, 0);

    // 2. Apply without expectedCardVersion fails closed.
    await assert.rejects(
      reconcileCardInvitation(client, card.id, { apply: true, actor: 'test-operator', deps: deps() }),
      EventInputError,
    );

    // 3. Apply with stale expectedCardVersion fails closed.
    await assert.rejects(
      reconcileCardInvitation(client, card.id, {
        apply: true,
        expectedCardVersion: card.version + 99,
        actor: 'test-operator',
        deps: deps(),
      }),
      EventConflictError,
    );

    // 4. Apply with exact expectedCardVersion succeeds.
    const applied = await reconcileCardInvitation(client, card.id, {
      apply: true,
      expectedCardVersion: preview.expectedCardVersion,
      actor: 'test-operator',
      deps: deps(),
    });
    assert.equal(applied.mode, 'apply');
    assert.equal(applied.written, true);
    assert.equal(applied.alreadyReconciled, false);
    assert.equal(applied.externalWrites.googleCalendar, 0);
    assert.equal(applied.externalWrites.email, 0);
    assert.equal(googleWrites(), 0);
    assert.equal(emailsSent, 0);
    assert.equal(applied.event?.status, 'approved');
    assert.equal(applied.event?.renderValues.topic, 'Synthetic Route Planning Episode');
    assert.equal(applied.event?.googleEventIds[HOLD_ORGANIZER], eventId);
    assert.equal(applied.event?.googleEventIds[COPY_CALENDAR], eventId);

    // Normal readback via event show now returns the managed event & hold, not a listing.
    const afterShow = await getEventDetail(client, card.id);
    assert.ok(afterShow.event);
    assert.equal(afterShow.event.id, `hold_${card.id}`);
    assert.equal(afterShow.event.status, 'approved');
    assert.equal(afterShow.event.renderValues.title, 'Synthetic Route Planning Episode');
    assert.equal(afterShow.event.googleEventIds[HOLD_ORGANIZER], eventId);
    assert.equal((afterShow as any).listing ?? null, null);

    // Card's original calendarInvites and timestamps are preserved.
    const updatedCard = (await getCardConsistent(client, card.id))!;
    assert.equal(updatedCard.eventTime?.eventKey, `hold_${card.id}`);
    assert.equal(updatedCard.eventTime?.startIso, START_ISO);
    assert.equal(updatedCard.eventTime?.endIso, END_ISO);
    assert.equal(updatedCard.calendarInvites?.length, 2);

    // 5. Already-reconciled scenario (idempotent replay in both preview and apply).
    const replayPreview = await reconcileCardInvitation(client, card.id, {
      apply: false,
      actor: 'test-operator',
      deps: deps(),
    });
    assert.equal(replayPreview.alreadyReconciled, true);
    assert.equal(replayPreview.written, false);
    assert.ok(replayPreview.checks.every((c) => c.ok));

    const replayApply = await reconcileCardInvitation(client, card.id, {
      apply: true,
      expectedCardVersion: updatedCard.version,
      actor: 'test-operator',
      deps: deps(),
    });
    assert.equal(replayApply.alreadyReconciled, true);
    assert.equal(replayApply.written, false);
    assert.equal(googleWrites(), 0);
    assert.equal(emailsSent, 0);
  });

  it('fails closed on manual/unrelated events, wrong lead time, declined guest, public calendar, or active owning hold', async () => {
    // 1. Mismatched iCalUID (manual/unrelated Google event).
    const manual = await seedCardWithDataOpsInvitation({ iCalUID: 'manual-unrelated-uid@google.com' });
    const manualPreview = await reconcileCardInvitation(client, manual.card.id, { actor: 'test-operator', deps: deps() });
    assert.equal(manualPreview.checks.find((c) => c.check === 'google-readback')?.ok, false);
    await assert.rejects(
      reconcileCardInvitation(client, manual.card.id, {
        apply: true,
        expectedCardVersion: manual.card.version,
        actor: 'test-operator',
        deps: deps(),
      }),
      EventConflictError,
    );

    // 2. Wrong join lead time (missing 5-minute lead).
    const badLead = await seedCardWithDataOpsInvitation({ startIso: START_ISO });
    await assert.rejects(
      reconcileCardInvitation(client, badLead.card.id, {
        apply: true,
        expectedCardVersion: badLead.card.version,
        actor: 'test-operator',
        deps: deps(),
      }),
      EventConflictError,
    );

    // 3. Declined guest.
    const declined = await seedCardWithDataOpsInvitation({ guestStatus: 'declined' });
    await assert.rejects(
      reconcileCardInvitation(client, declined.card.id, {
        apply: true,
        expectedCardVersion: declined.card.version,
        actor: 'test-operator',
        deps: deps(),
      }),
      EventConflictError,
    );

    // 4. Public calendar entry present.
    const pub = await seedCardWithDataOpsInvitation({ includePublicCalendar: true });
    await assert.rejects(
      reconcileCardInvitation(client, pub.card.id, {
        apply: true,
        expectedCardVersion: pub.card.version,
        actor: 'test-operator',
        deps: deps(),
      }),
      EventConflictError,
    );

    // 5. Active owning hold already exists for this Card.
    const activeHold = await seedCardWithDataOpsInvitation();
    await client.send(
      new PutCommand({
        TableName: TABLE_CALENDAR,
        Item: {
          PK: `CALHOLD#hold_other_${activeHold.card.id}`,
          SK: `CALHOLD#hold_other_${activeHold.card.id}`,
          id: `hold_other_${activeHold.card.id}`,
          cardId: activeHold.card.id,
          status: 'confirmed',
          date: '2027-02-15',
          startIso: START_ISO,
          proposedAt: START_ISO,
        },
      }),
    );
    await assert.rejects(
      reconcileCardInvitation(client, activeHold.card.id, {
        apply: true,
        expectedCardVersion: activeHold.card.version,
        actor: 'test-operator',
        deps: deps(),
      }),
      EventConflictError,
    );

    assert.equal(googleWrites(), 0);
    assert.equal(emailsSent, 0);
  });

  it('adopts an existing Orin podcast invitation and silently PATCHes metadata on organizer and copy without changing IDs, attendees, RSVPs, or slot', async () => {
    const [personalCopy] = DEFAULT_HOLD_GOOGLE_CALENDARS;
    const initialAttendees = [
      { email: HOLD_ORGANIZER, organizer: true, self: true, responseStatus: 'accepted' },
      { email: GUEST, displayName: 'Synthetic Guest', responseStatus: 'accepted' },
      { email: OWNER_WORK_EMAIL, responseStatus: 'needsAction' },
      { email: OWNER_PERSONAL_CALENDAR, responseStatus: 'accepted' },
    ];
    const { card, eventId } = await seedCardWithDataOpsInvitation({
      templateIdOverride: canonicalPodcastTemplateId,
      copyCalendar: personalCopy,
      title: 'Podcast conversation with Synthetic Guest',
      attendees: initialAttendees,
    });

    // 1. Reconcile preview + apply (DynamoDB-only adoption).
    const preview = await reconcileCardInvitation(client, card.id, {
      apply: false,
      actor: 'test-operator',
      deps: deps(),
    });
    assert.ok(preview.checks.every((c) => c.ok), JSON.stringify(preview.checks));
    const applied = await reconcileCardInvitation(client, card.id, {
      apply: true,
      expectedCardVersion: preview.expectedCardVersion,
      actor: 'test-operator',
      deps: deps(),
    });
    assert.equal(applied.written, true);
    assert.equal(applied.event?.reconciledFromEventKey, `card:${card.id}`);
    assert.equal(googleWrites(), 0);
    assert.equal(emailsSent, 0);

    // 2. Silent metadata-only update under strict PATCH-only (sendUpdates=none) fixture.
    google.calls.length = 0;
    const updated = await updateEvent(client, card.id, {
      title: 'How to Speed Up Route Planning',
      topic: 'How to Speed Up Route Planning',
      actor: 'test-operator',
      deps: strictSilentPatchOnlyDeps(),
    });

    assert.equal(updated.sync.state, 'synced', JSON.stringify(updated.sync));
    assert.equal(updated.event.status, 'approved');
    assert.equal(updated.event.generation, 1);
    assert.equal(updated.event.identityGeneration, 1);
    assert.equal(updated.event.reconciledFromEventKey, `card:${card.id}`);
    assert.equal(updated.event.renderValues.title, 'How to Speed Up Route Planning');
    assert.equal(updated.event.renderValues.topic, 'How to Speed Up Route Planning');
    assert.equal(updated.card.title, 'How to Speed Up Route Planning');
    assert.equal(updated.card.eventTime?.sync, 'synced');
    assert.deepEqual(updated.event.googleEventIds, {
      [HOLD_ORGANIZER]: eventId,
      [personalCopy]: eventId,
    });
    assert.equal(emailsSent, 0);

    // Only PATCH calls with sendUpdates=none; zero import/create/delete/mail, and no attendees/start/end mutation in PATCH payload.
    const writeCalls = google.calls.filter(
      (call) => call.method !== 'GET' && call.url.pathname !== '/api/agent/token',
    );
    assert.equal(writeCalls.length, 2);
    for (const call of writeCalls) {
      assert.equal(call.method, 'PATCH');
      assert.equal(call.url.searchParams.get('sendUpdates'), 'none');
      assert.equal('attendees' in (call.body || {}), false, 'metadata PATCH must not overwrite attendees or RSVPs');
      assert.equal('start' in (call.body || {}), false, 'metadata PATCH must not touch start slot');
      assert.equal('end' in (call.body || {}), false, 'metadata PATCH must not touch end slot');
    }

    // Both organizer and personal copy retain original IDs, iCalUID, organizer, slot, attendees, and RSVPs.
    for (const cal of [HOLD_ORGANIZER, personalCopy]) {
      const live = google.events.get(cal)!.get(eventId)!;
      assert.equal(live.id, eventId);
      assert.equal(live.iCalUID, `${eventId}@google.com`);
      assert.equal(live.organizer.email, HOLD_ORGANIZER);
      assert.equal(live.summary, 'Synthetic Guest at DataTalks.Club Podcast');
      assert.equal(
        live.description,
        `Zoom link: ${HOLD_ZOOM_LOCATION}\n\nPodcast document: https://dataops.example/podcast-docs/sdoc-synthetic`,
      );
      assert.deepEqual(live.start, { dateTime: LEAD_START_ISO, timeZone: 'Europe/Berlin' });
      assert.deepEqual(live.end, { dateTime: END_ISO, timeZone: 'Europe/Berlin' });
      assert.deepEqual(live.attendees, initialAttendees);
      assert.equal(live.extendedProperties?.private?.dataopsHoldId, `hold_${card.id}`);
    }
  });

  it('adopts a policy-rendered invitation and reconciles a pending deferred v2 metadata update silently onto both copies', async () => {
    const initialAttendees = [
      { email: MEMBER, responseStatus: 'accepted' },
      { email: GUEST, responseStatus: 'accepted' },
    ];
    const { card, eventId } = await seedCardWithDataOpsInvitation({
      templateIdOverride: webinarTemplateId,
      copyCalendar: COPY_CALENDAR,
      summary: 'webinar: Old Working Title',
      attendees: initialAttendees,
    });

    const preview = await reconcileCardInvitation(client, card.id, {
      actor: 'test-operator',
      deps: deps([COPY_CALENDAR]),
    });
    assert.ok(preview.checks.every((c) => c.ok), JSON.stringify(preview.checks));
    await reconcileCardInvitation(client, card.id, {
      apply: true,
      expectedCardVersion: preview.expectedCardVersion,
      actor: 'test-operator',
      deps: deps([COPY_CALENDAR]),
    });

    // Simulate a temporary broker/identity deferral on initial update (creating v2 pending), then recover via event update / retry.
    google.state.failCalendar = HOLD_ORGANIZER;
    const deferred = await updateEvent(client, card.id, {
      title: 'How to Speed Up Route Planning',
      topic: 'How to Speed Up Route Planning',
      actor: 'test-operator',
      deps: deps([COPY_CALENDAR]),
    });
    assert.equal(deferred.sync.state, 'deferred');
    assert.equal(deferred.event.version, 2);
    assert.equal(deferred.event.operations.at(-1)?.state, 'pending');
    google.state.failCalendar = '';
    google.calls.length = 0;

    // Re-running event update with the same topic reconciles the pending v2 operation silently in place.
    const recovered = await updateEvent(client, card.id, {
      title: 'How to Speed Up Route Planning',
      topic: 'How to Speed Up Route Planning',
      actor: 'test-operator',
      deps: strictSilentPatchOnlyDeps([COPY_CALENDAR]),
    });
    assert.equal(recovered.sync.state, 'synced');
    assert.equal(recovered.event.operations.at(-1)?.state, 'complete');
    assert.equal(emailsSent, 0);

    for (const cal of [HOLD_ORGANIZER, COPY_CALENDAR]) {
      const live = google.events.get(cal)!.get(eventId)!;
      assert.equal(live.id, eventId);
      assert.equal(live.iCalUID, `${eventId}@google.com`);
      assert.equal(live.summary, 'webinar: How to Speed Up Route Planning');
      assert.match(live.description, /Topic: How to Speed Up Route Planning/);
      assert.deepEqual(live.attendees, initialAttendees);
      assert.deepEqual(live.start, { dateTime: LEAD_START_ISO, timeZone: 'Europe/Berlin' });
      assert.deepEqual(live.end, { dateTime: END_ISO, timeZone: 'Europe/Berlin' });
    }
  });

  it('fails closed before any Google write when live provider identity, copy identity, slot, attendees, or DynamoDB reconciliation evidence is foreign or mismatched', async () => {
    const adoptValid = async () => {
      const [personalCopy] = DEFAULT_HOLD_GOOGLE_CALENDARS;
      const seeded = await seedCardWithDataOpsInvitation({
        templateIdOverride: canonicalPodcastTemplateId,
        copyCalendar: personalCopy,
        attendees: [
          { email: GUEST, responseStatus: 'accepted' },
          { email: OWNER_WORK_EMAIL, responseStatus: 'needsAction' },
          { email: OWNER_PERSONAL_CALENDAR, responseStatus: 'accepted' },
        ],
      });
      const preview = await reconcileCardInvitation(client, seeded.card.id, {
        actor: 'test-operator',
        deps: deps(),
      });
      assert.ok(preview.checks.every((c) => c.ok));
      await reconcileCardInvitation(client, seeded.card.id, {
        apply: true,
        expectedCardVersion: preview.expectedCardVersion,
        actor: 'test-operator',
        deps: deps(),
      });
      return { ...seeded, personalCopy };
    };

    const cases: Array<{
      name: string;
      tamper: (ctx: Awaited<ReturnType<typeof adoptValid>>) => Promise<void>;
    }> = [
      {
        name: 'foreign iCalUID on live organizer event',
        tamper: async ({ eventId }) => {
          google.events.get(HOLD_ORGANIZER)!.get(eventId)!.iCalUID = 'foreign-uid@google.com';
        },
      },
      {
        name: 'foreign iCalUID on personal copy (must fail before patching organizer or copy)',
        tamper: async ({ eventId, personalCopy }) => {
          google.events.get(personalCopy)!.get(eventId)!.iCalUID = 'foreign-copy-uid@google.com';
        },
      },
      {
        name: 'foreign organizer on personal copy',
        tamper: async ({ eventId, personalCopy }) => {
          google.events.get(personalCopy)!.get(eventId)!.organizer = { email: 'foreign@example.invalid' };
        },
      },
      {
        name: 'deleted/missing personal copy (must fail closed without DELETE or POST /import)',
        tamper: async ({ eventId, personalCopy }) => {
          google.events.get(personalCopy)!.delete(eventId);
        },
      },
      {
        name: 'cancelled personal copy (must fail closed without DELETE or POST /import)',
        tamper: async ({ eventId, personalCopy }) => {
          google.events.get(personalCopy)!.get(eventId)!.status = 'cancelled';
        },
      },
      {
        name: 'drifted live attendees on organizer',
        tamper: async ({ eventId }) => {
          google.events.get(HOLD_ORGANIZER)!.get(eventId)!.attendees = [
            { email: 'stranger@example.invalid', responseStatus: 'accepted' },
          ];
        },
      },
      {
        name: 'drifted live time slot on organizer',
        tamper: async ({ eventId }) => {
          google.events.get(HOLD_ORGANIZER)!.get(eventId)!.start = {
            dateTime: '2027-02-15T15:25:00.000Z',
            timeZone: 'Europe/Berlin',
          };
        },
      },
      {
        name: 'forged reconciledFromEventKey pointing to another Card',
        tamper: async ({ card }) => {
          const holdId = `hold_${card.id}`;
          await client.send(
            new UpdateCommand({
              TableName: TABLE_CALENDAR,
              Key: { PK: `CALHOLD#${holdId}`, SK: `CALHOLD#${holdId}` },
              UpdateExpression: 'SET reconciledFromEventKey = :foreign',
              ExpressionAttributeValues: { ':foreign': 'card:00000000-0000-0000-0000-000000000000' },
            }),
          );
        },
      },
      {
        name: 'missing reconciliation operation journal proof for reconciledFromEventKey',
        tamper: async ({ card, eventId, personalCopy }) => {
          const holdId = `hold_${card.id}`;
          const opHash = reconcileCardOperationHash(`card:${card.id}`, {
            [HOLD_ORGANIZER]: eventId,
            [personalCopy]: eventId,
          });
          const opKey = reconcileCardOperationKey(card.id, opHash);
          // Replace the reconciliation journal proof with an ordinary non-reconcile operation journal
          // so getEventRecord loads cleanly while resolveValidatedGoogleEventKey sees no reconciliation proof.
          const fakeOpKey = `approve-${card.id}-unreconciled`;
          await client.send(
            new PutCommand({
              TableName: TABLE_CALENDAR,
              Item: {
                PK: `CALEVENTLOG#${holdId}`,
                SK: `OP#${fakeOpKey}`,
                operation: {
                  key: fakeOpKey,
                  fingerprint: 'fake',
                  transition: 'approve',
                  state: 'complete',
                  result: { googleEventIds: { [HOLD_ORGANIZER]: eventId, [personalCopy]: eventId } },
                  desired: {
                    summary: 'Synthetic Guest at DataTalks.Club Podcast',
                    description: `Zoom link: ${HOLD_ZOOM_LOCATION}`,
                    location: HOLD_ZOOM_LOCATION,
                    attendees: [GUEST, OWNER_WORK_EMAIL, OWNER_PERSONAL_CALENDAR],
                    startIso: LEAD_START_ISO,
                    endIso: END_ISO,
                    timeZone: 'Europe/Berlin',
                    sendUpdates: 'none',
                    emails: [],
                  },
                },
                generation: 1,
                previousGoogleEventIds: [],
              },
            }),
          );
          await client.send(
            new UpdateCommand({
              TableName: TABLE_CALENDAR,
              Key: { PK: `CALHOLD#${holdId}`, SK: `CALHOLD#${holdId}` },
              UpdateExpression: 'SET latestOperationKey = :k',
              ExpressionAttributeValues: { ':k': fakeOpKey },
            }),
          );
          await client.send(
            new DeleteCommand({
              TableName: TABLE_CALENDAR,
              Key: { PK: `CALEVENTLOG#${holdId}`, SK: `OP#${opKey}` },
            }),
          );
        },
      },
      {
        name: 'tampered googleEventIds diverging from reconciliation journal proof',
        tamper: async ({ card, eventId, personalCopy }) => {
          const holdId = `hold_${card.id}`;
          await client.send(
            new UpdateCommand({
              TableName: TABLE_CALENDAR,
              Key: { PK: `CALHOLD#${holdId}`, SK: `CALHOLD#${holdId}` },
              UpdateExpression: 'SET googleEventIds = :ids',
              ExpressionAttributeValues: {
                ':ids': {
                  [HOLD_ORGANIZER]: 'tampered-id',
                  [personalCopy]: eventId,
                },
              },
            }),
          );
        },
      },
    ];

    for (const testCase of cases) {
      const ctx = await adoptValid();
      await testCase.tamper(ctx);
      const orgBefore = structuredClone(google.events.get(HOLD_ORGANIZER)!.get(ctx.eventId));
      const copyBefore = structuredClone(google.events.get(ctx.personalCopy)!.get(ctx.eventId));
      google.calls.length = 0;
      const emailsBefore = emailsSent;

      const result = await updateEvent(client, ctx.card.id, {
        title: 'How to Speed Up Route Planning',
        topic: 'How to Speed Up Route Planning',
        actor: 'test-operator',
        deps: strictSilentPatchOnlyDeps(),
      });

      assert.equal(result.sync.state, 'deferred', `Expected deferred for: ${testCase.name}`);
      assert.match(
        result.sync.reason || '',
        /Google event organizer or identity does not match the Orin invitation\./,
        `Unexpected deferral reason for ${testCase.name}: ${result.sync.reason}`,
      );
      assert.equal(googleWrites(), 0, `Expected zero Google writes for: ${testCase.name}`);
      assert.equal(emailsSent, emailsBefore, `Expected zero emails for: ${testCase.name}`);
      assert.deepEqual(google.events.get(HOLD_ORGANIZER)!.get(ctx.eventId), orgBefore, testCase.name);
      assert.deepEqual(google.events.get(ctx.personalCopy)!.get(ctx.eventId), copyBefore, testCase.name);

      // Retry also fails closed without writing.
      const retried = await retryEventOperation(client, ctx.card.id, {
        actor: 'test-operator',
        deps: strictSilentPatchOnlyDeps(),
      });
      assert.equal(retried.sync.state, 'deferred', `Expected retry deferred for: ${testCase.name}`);
      assert.equal(googleWrites(), 0, `Expected zero Google writes on retry for: ${testCase.name}`);
    }
  });
});
