import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { TABLE_CALENDAR, TABLE_CARDS } from '../src/db/tableNames';
import { HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import {
  EventConflictError,
  EventInputError,
  getEventDetail,
  setEventEmailSenderForTests,
} from '../src/events/service';
import { reconcileCardInvitation } from '../src/events/reconcileCard';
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
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let emailsSent = 0;

const deps = (): HoldGoogleDeps => ({
  credential: 'test-machine',
  connectionId: 'orin-calendar',
  fetchImpl: google.fetchImpl,
});

const googleWrites = () =>
  google.calls.filter((call) => call.method !== 'GET' && call.url.pathname !== '/api/agent/token').length;

async function seedCardWithDataOpsInvitation(opts: {
  title?: string;
  guestStatus?: string;
  organizerEmail?: string;
  iCalUID?: string;
  location?: string;
  startIso?: string;
  attendees?: Array<{ email: string; responseStatus: string }>;
  includePublicCalendar?: boolean;
  includeHistoricalHold?: boolean;
  includeFailedIntake?: boolean;
  archived?: boolean;
} = {}) {
  const card = await createCard(client, {
    ...templateLink({ id: templateId, version: 1 } as any),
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
    [COPY_CALENDAR]: eventId,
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
    calMap.set(eventId, {
      id: eventId,
      status: 'confirmed',
      iCalUID,
      summary: 'Synthetic Guest at DataTalks.Club Podcast',
      description: `Zoom link: ${opts.location ?? HOLD_ZOOM_LOCATION}`,
      location: opts.location ?? HOLD_ZOOM_LOCATION,
      organizer: { email: opts.organizerEmail ?? HOLD_ORGANIZER },
      start: { dateTime: opts.startIso ?? LEAD_START_ISO, timeZone: 'Europe/Berlin' },
      end: { dateTime: END_ISO, timeZone: 'Europe/Berlin' },
      attendees,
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
    const { card, eventId } = await seedCardWithDataOpsInvitation({
      includeFailedIntake: true,
    });

    // Before recovery: event show misclassifies card:<id> as listing.
    const beforeShow = await getEventDetail(client, card.id);
    assert.equal(beforeShow.event, null);
    assert.ok((beforeShow as any).listing);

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
});
