import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { HOLD_ORGANIZER, createHoldGoogleEvents, updateHoldGoogleEvents } from '../src/calendar/holdGoogleSync';

/**
 * A personal-calendar copy Google cancelled or deleted must not defer the
 * invitation forever: approve, retry and confirm-hold all sync through here.
 */

/** A synthetic personal calendar holding a copy of the invitation. */
const COPY = 'personal-copy@example.invalid';
const HOST = 'host@example.invalid';
const GUEST = 'guest@example.invalid';
const ZOOM = 'https://zoom.us/j/12345678901';
const KEY = 'hold_cancelledcopy';
const uid = `${createHash('sha256').update(KEY).digest('hex')}@google.com`;

const PROPOSED = {
  eventKey: KEY, summary: '[Proposed] Synthetic episode', description: '',
  startIso: '2027-04-05T15:00:00.000Z', endIso: '2027-04-05T16:00:00.000Z', timeZone: 'Europe/Berlin',
};
/** The same invitation approved: slot start minus the five-minute join lead. */
const APPROVED = {
  ...PROPOSED, summary: 'Synthetic episode', startIso: '2027-04-05T14:55:00.000Z',
  description: `Zoom link: ${ZOOM}`, location: ZOOM, attendees: [GUEST, HOST, COPY],
};

type Call = { calendar: string; method: string; segment?: string; sendUpdates: string | null; body?: any };
type GoogleOptions = {
  importIds?: 'derived' | 'fresh';
  deletedStatus?: number;
  /** Google holding on to a deleted event's id. */
  keepsId?: boolean;
  restoredIdentity?: 'invitation' | 'foreign';
  /** Google answering the restore but leaving the event cancelled. */
  staysCancelled?: boolean;
};

/**
 * Google as the recovery meets it: a stored event is live, a cancelled stub
 * (only its id is guaranteed), or deleted. `keepsId` is Google keeping a
 * deleted event's id: the delete answers 410, the re-import of the same
 * iCalUID is refused as a duplicate, and only an update restores the event.
 */
function fakeGoogle(options: GoogleOptions = {}) {
  const calls: Call[] = [];
  const calendars = new Map<string, Map<string, any>>();
  let sequence = 0;
  const events = (calendar: string) => {
    if (!calendars.has(calendar)) calendars.set(calendar, new Map<string, any>());
    return calendars.get(calendar)!;
  };
  /** An HTTP status every import is refused with from now on. */
  const state = { importStatus: 0 };
  const error = (status: number, reason: string, message: string) =>
    new Response(JSON.stringify({ error: { code: status, message, errors: [{ domain: 'global', reason, message }] } }), { status });
  const notFound = () => options.deletedStatus === 410
    ? error(410, 'deleted', 'Resource has been deleted') : error(404, 'notFound', 'Not Found');
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    if (url.pathname === '/api/agent/token') return Response.json({ access_token: 'test-google' });
    if (url.pathname.endsWith('/calendars/primary')) return Response.json({ id: HOLD_ORGANIZER });
    const match = url.pathname.match(/\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    assert.ok(match, `unexpected ${method} ${url.pathname}`);
    const calendar = decodeURIComponent(match[1]);
    const segment = match[2] && decodeURIComponent(match[2]);
    const store = events(calendar);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ calendar, method, segment, sendUpdates: url.searchParams.get('sendUpdates'), body });
    if (method === 'GET' && !segment) {
      // events.list leaves deleted events out unless showDeleted is set.
      const wanted = url.searchParams.get('iCalUID');
      return Response.json({ items: [...store.values()].filter(event => event.status !== 'cancelled' && event.iCalUID === wanted) });
    }
    if (method === 'GET') {
      const stored = store.get(segment!);
      if (!stored || (stored.status === 'cancelled' && stored.hidden)) return notFound();
      // A cancelled event is only guaranteed to have its id.
      return Response.json(stored.status === 'cancelled' ? { id: stored.id, status: stored.status } : stored);
    }
    if (method === 'DELETE') {
      if (options.keepsId && store.get(segment!)?.status === 'cancelled') return error(410, 'deleted', 'Resource has been deleted');
      store.delete(segment!);
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && segment === 'import') {
      if (state.importStatus) return error(state.importStatus, 'invalid', 'The request is invalid.');
      // Google names an imported event after the local part of an "@google.com" iCalUID.
      const id = options.importIds === 'fresh' ? `event-${++sequence}` : body.iCalUID.replace(/@google\.com$/, '');
      if (options.keepsId && store.has(id)) return error(409, 'duplicate', 'The requested identifier already exists.');
      const event = { ...body, id, status: 'confirmed' };
      store.set(id, event);
      return Response.json(event);
    }
    if (method === 'PATCH') {
      const before = store.get(segment!);
      assert.ok(before, `PATCH of an event Google no longer has (${calendar} ${segment})`);
      const event = { ...before, ...body };
      if (before.status === 'cancelled' && body.status === 'confirmed') {
        // An update restores a deleted event under the identity it kept.
        event.hidden = false;
        if (options.restoredIdentity === 'foreign') event.iCalUID = 'another-event@google.com';
        if (options.staysCancelled) event.status = 'cancelled';
      }
      store.set(segment!, event);
      return Response.json(event);
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  }) as typeof fetch;
  return { calls, calendars, events, state, fetchImpl };
}

const deps = (google: ReturnType<typeof fakeGoogle>) => ({
  credential: 'test-machine', connectionId: 'orin-selected', fetchImpl: google.fetchImpl, calendarIds: [COPY],
});
const writes = (calls: Call[]) => calls.filter(call => call.method !== 'GET');
const shape = (call: Call) => `${call.method} ${call.segment ?? ''} ${call.sendUpdates}`.trim();

/** A live proposal on both calendars, as an approve or retry starts from it. */
async function proposal(options: GoogleOptions = {}) {
  const google = fakeGoogle(options);
  const created = await createHoldGoogleEvents(PROPOSED, deps(google));
  assert.equal(created.state, 'synced', JSON.stringify(created));
  google.calls.length = 0;
  return { google, ids: created.eventIds };
}

/** Google cancels the stored personal copy; all it guarantees afterwards is the id. */
function cancelCopy(google: ReturnType<typeof fakeGoogle>, ids: Record<string, string>, hidden = false) {
  const id = ids[COPY];
  google.events(COPY).set(id, { ...google.events(COPY).get(id), status: 'cancelled', ...(hidden ? { hidden: true } : {}) });
}
const liveCopy = (id: string) => ({
  id, status: 'confirmed', iCalUID: uid, organizer: { email: HOLD_ORGANIZER },
  summary: PROPOSED.summary, attendees: [{ email: COPY }],
});

describe('hold Google sync: a stored personal copy Google cancelled or deleted', () => {
  it('drops a cancelled copy and re-imports it on the same identity, so the organizer invitation completes', async () => {
    const { google, ids } = await proposal();
    cancelCopy(google, ids);

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    assert.equal(sync.eventIds[HOLD_ORGANIZER], ids[HOLD_ORGANIZER], 'the same organizer event, never a new one');
    assert.equal(sync.eventIds[COPY], ids[COPY], 'the re-import lands on the id Google derives from the iCalUID');
    const [drop, reimport, copyPatch, organizerPatch] = writes(google.calls);
    // The stub is dropped silently, then the copy returns under the same iCalUID.
    assert.deepEqual([drop.method, drop.calendar, drop.segment, drop.sendUpdates], ['DELETE', COPY, ids[COPY], 'none']);
    assert.deepEqual([reimport.method, reimport.calendar, reimport.segment], ['POST', COPY, 'import']);
    assert.equal(reimport.body.iCalUID, uid);
    assert.equal(reimport.body.organizer.email, HOLD_ORGANIZER);
    assert.deepEqual(reimport.body.attendees, [{ email: COPY }], 'a copy lists only its own calendar, never the guest');
    assert.deepEqual([copyPatch.method, copyPatch.calendar, copyPatch.segment, copyPatch.sendUpdates], ['PATCH', COPY, ids[COPY], 'none']);
    assert.ok(!('attendees' in copyPatch.body), 'the copy PATCH cannot email anyone');
    assert.deepEqual(
      [organizerPatch.method, organizerPatch.calendar, organizerPatch.segment, organizerPatch.sendUpdates],
      ['PATCH', HOLD_ORGANIZER, ids[HOLD_ORGANIZER], 'all'],
    );
    assert.deepEqual(organizerPatch.body.attendees, [{ email: GUEST }, { email: HOST }, { email: COPY }]);
    const copy = google.events(COPY).get(sync.eventIds[COPY]);
    assert.deepEqual(
      [copy.iCalUID, copy.organizer.email, copy.summary, copy.start.dateTime, copy.end.dateTime, copy.location],
      [uid, HOLD_ORGANIZER, 'Synthetic episode', '2027-04-05T14:55:00.000Z', '2027-04-05T16:00:00.000Z', ZOOM],
    );
    const organizer = google.events(HOLD_ORGANIZER).get(sync.eventIds[HOLD_ORGANIZER]);
    assert.deepEqual(
      [organizer.summary, organizer.start.dateTime, organizer.end.dateTime, organizer.location],
      ['Synthetic episode', '2027-04-05T14:55:00.000Z', '2027-04-05T16:00:00.000Z', ZOOM],
    );
  });

  it('restores a cancelled copy in place when Google keeps its id and refuses the re-import as a duplicate', async () => {
    const { google, ids } = await proposal({ keepsId: true });
    cancelCopy(google, ids);

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    assert.equal(sync.eventIds[COPY], ids[COPY]);
    const [drop, refused, restore] = writes(google.calls);
    assert.deepEqual([drop.method, drop.sendUpdates], ['DELETE', 'none']);
    assert.deepEqual([refused.method, refused.segment], ['POST', 'import']);
    // The update that restores the copy is silent and carries no guest; the
    // organizer invitation that follows is still the only notifying write.
    assert.deepEqual([restore.method, restore.segment, restore.sendUpdates, restore.body.status], ['PATCH', ids[COPY], 'none', 'confirmed']);
    assert.ok(!('attendees' in restore.body));
    assert.deepEqual(writes(google.calls).filter(call => call.sendUpdates === 'all').map(shape),
      [`PATCH ${ids[HOLD_ORGANIZER]} all`]);
    const copy = google.events(COPY).get(ids[COPY]);
    assert.deepEqual(
      [copy.status, copy.iCalUID, copy.organizer.email, copy.summary, copy.start.dateTime, copy.location],
      ['confirmed', uid, HOLD_ORGANIZER, 'Synthetic episode', '2027-04-05T14:55:00.000Z', ZOOM],
    );
  });

  it('restores a deleted copy in place when Google still holds its id', async () => {
    const { google, ids } = await proposal({ keepsId: true });
    cancelCopy(google, ids, true);

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    // Nothing is left to drop: the refused re-import goes straight to the restore.
    assert.deepEqual(writes(google.calls).map(shape),
      ['POST import null', `PATCH ${ids[COPY]} none`, `PATCH ${ids[COPY]} none`, `PATCH ${ids[HOLD_ORGANIZER]} all`]);
  });

  it('leaves the copy gone and invites nobody when the restored event is not the invitation', async () => {
    const { google, ids } = await proposal({ keepsId: true, restoredIdentity: 'foreign' });
    cancelCopy(google, ids);

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'deferred');
    assert.match(sync.reason, /refused to re-import the stored copy/);
    assert.equal(google.events(COPY).has(ids[COPY]), false, 'no foreign live event is left on the invitation id');
    assert.equal(writes(google.calls).some(call => call.sendUpdates === 'all'), false);
    assert.equal(google.events(HOLD_ORGANIZER).get(ids[HOLD_ORGANIZER]).summary, PROPOSED.summary);
  });

  it('defers when Google answers the restore but leaves the copy cancelled', async () => {
    const { google, ids } = await proposal({ keepsId: true, staysCancelled: true });
    cancelCopy(google, ids);

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'deferred');
    assert.match(sync.reason, /organizer or identity does not match/);
    assert.equal(writes(google.calls).some(call => call.sendUpdates === 'all'), false, 'nobody is invited');
    assert.equal(google.events(HOLD_ORGANIZER).get(ids[HOLD_ORGANIZER]).summary, PROPOSED.summary);
  });

  it('still defers on any other import failure, without trying to restore the copy', async () => {
    const { google, ids } = await proposal();
    cancelCopy(google, ids);
    google.state.importStatus = 400;

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'deferred');
    assert.match(sync.reason, /HTTP 400/);
    assert.deepEqual(writes(google.calls).map(shape), [`DELETE ${ids[COPY]} none`, 'POST import null']);
  });

  it('re-imports a stored copy Google deleted (404 and 410)', async () => {
    for (const deletedStatus of [404, 410]) {
      const { google, ids } = await proposal({ deletedStatus });
      google.events(COPY).delete(ids[COPY]);

      const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

      assert.equal(sync.state, 'synced', JSON.stringify(sync));
      assert.equal(sync.eventIds[HOLD_ORGANIZER], ids[HOLD_ORGANIZER]);
      const done = writes(google.calls);
      assert.equal(done.some(call => call.method === 'DELETE'), false, 'nothing is left to drop');
      assert.equal(done.filter(call => call.segment === 'import').length, 1, 'only the deleted copy is imported');
      assert.equal(done.find(call => call.segment === 'import')?.calendar, COPY);
      assert.equal(google.events(COPY).get(sync.eventIds[COPY]).iCalUID, uid);
    }
  });

  it('records a fresh id when Google re-imports the copy under one', async () => {
    const { google, ids } = await proposal({ importIds: 'fresh' });
    cancelCopy(google, ids);

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    assert.notEqual(sync.eventIds[COPY], ids[COPY], 'the stored id is replaced by the re-imported one');
    assert.equal(sync.eventIds[HOLD_ORGANIZER], ids[HOLD_ORGANIZER]);
    assert.equal(google.events(COPY).get(sync.eventIds[COPY]).iCalUID, uid);
  });

  it('adopts the one live copy under the same identity instead of importing a second one', async () => {
    const { google, ids } = await proposal();
    google.events(COPY).delete(ids[COPY]);
    google.events(COPY).set('recreated-copy', liveCopy('recreated-copy'));

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    assert.equal(sync.eventIds[COPY], 'recreated-copy');
    assert.equal(writes(google.calls).some(call => call.method === 'POST'), false, 'nothing is imported');
    assert.equal(writes(google.calls).find(call => call.calendar === COPY)?.segment, 'recreated-copy');
    assert.equal(google.events(COPY).size, 1);
  });

  it('still defers a live event that does not match the invitation identity', async () => {
    for (const [calendar, field] of [[COPY, 'iCalUID'], [COPY, 'organizer'], [HOLD_ORGANIZER, 'iCalUID']] as const) {
      const { google, ids } = await proposal();
      if (field === 'iCalUID') google.events(calendar).get(ids[calendar]).iCalUID = 'another-event@google.com';
      else google.events(calendar).get(ids[calendar]).organizer = { email: HOST };

      const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

      assert.deepEqual(sync, {
        state: 'deferred', reason: 'Google event organizer or identity does not match the Orin invitation.', eventIds: ids,
      });
      assert.deepEqual(writes(google.calls), [], `${calendar}: nothing is written`);
    }
  });

  it('still defers on a cancelled organizer event instead of recreating the invitation', async () => {
    const { google, ids } = await proposal();
    google.events(HOLD_ORGANIZER).set(ids[HOLD_ORGANIZER], { id: ids[HOLD_ORGANIZER], status: 'cancelled' });

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'deferred');
    assert.match(sync.reason, /organizer or identity does not match/);
    assert.deepEqual(writes(google.calls), [], 'no organizer event is re-created and nobody is invited');
  });

  it('still defers on a cancelled organizer event that keeps its identity, instead of patching it back', async () => {
    const { google, ids } = await proposal();
    const live = google.events(HOLD_ORGANIZER).get(ids[HOLD_ORGANIZER]);
    // Google guarantees only the id of a cancelled event; it may still return the rest.
    google.events(HOLD_ORGANIZER).set(ids[HOLD_ORGANIZER], { ...live, status: 'cancelled' });

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'deferred');
    assert.match(sync.reason, /organizer or identity does not match/);
    assert.deepEqual(writes(google.calls), [], 'a cancelled invitation is neither revived nor replaced');
  });

  it('still defers an ambiguous identity: two live copies under the same iCalUID', async () => {
    const { google, ids } = await proposal();
    cancelCopy(google, ids);
    for (const id of ['copy-a', 'copy-b']) google.events(COPY).set(id, liveCopy(id));

    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));

    assert.equal(sync.state, 'deferred');
    assert.match(sync.reason, /multiple calendar copies; reconcile before sending/);
    assert.deepEqual(writes(google.calls), [], 'not even the cancelled stub is dropped');
  });

  it('notifies exactly once: one silent recovery, one organizer invitation, none on a rerun', async () => {
    // The recovery itself sends a single organizer invitation; everything else is silent.
    const first = await proposal();
    cancelCopy(first.google, first.ids);
    const recovered = await updateHoldGoogleEvents(first.ids, APPROVED, deps(first.google));
    assert.equal(recovered.state, 'synced', JSON.stringify(recovered));
    assert.deepEqual(writes(first.google.calls).map(shape),
      [`DELETE ${first.ids[COPY]} none`, 'POST import null', `PATCH ${first.ids[COPY]} none`, `PATCH ${first.ids[HOLD_ORGANIZER]} all`]);

    // The organizer already carries the invitation (a retry after a lost response): the copy is restored without inviting again.
    const again = await proposal();
    const sent = await updateHoldGoogleEvents(again.ids, APPROVED, deps(again.google));
    assert.equal(sent.state, 'synced');
    cancelCopy(again.google, sent.eventIds);
    again.google.calls.length = 0;
    const silent = await updateHoldGoogleEvents(sent.eventIds, APPROVED, deps(again.google));
    assert.equal(silent.state, 'synced', JSON.stringify(silent));
    assert.deepEqual(writes(again.google.calls).map(shape),
      [`DELETE ${sent.eventIds[COPY]} none`, 'POST import null', `PATCH ${sent.eventIds[COPY]} none`]);

    // A rerun on the restored ids restores nothing and invites nobody: only the usual silent copy PATCH remains.
    first.google.calls.length = 0;
    const rerun = await updateHoldGoogleEvents(recovered.eventIds, APPROVED, deps(first.google));
    assert.equal(rerun.state, 'synced', JSON.stringify(rerun));
    assert.deepEqual(rerun.eventIds, recovered.eventIds);
    assert.ok(writes(first.google.calls).every(call => call.method === 'PATCH' && call.calendar === COPY && call.sendUpdates === 'none'));
  });

  it('never writes the private invitation to the public DTC events calendar', async () => {
    const reason = /cannot be written to the public DTC events calendar/;
    for (const withPublic of [
      async () => {
        const { google, ids } = await proposal();
        return { google, sync: await updateHoldGoogleEvents({ ...ids, [PUBLIC_DTC_EVENTS_CALENDAR]: 'legacy-entry' }, APPROVED, deps(google)) };
      },
      async () => {
        const google = fakeGoogle();
        return { google, sync: await updateHoldGoogleEvents({}, APPROVED, { ...deps(google), calendarIds: [COPY, PUBLIC_DTC_EVENTS_CALENDAR] }) };
      },
    ]) {
      const { google, sync } = await withPublic();
      assert.equal(sync.state, 'deferred');
      assert.match(sync.reason, reason);
      assert.deepEqual(google.calls, [], 'refused before any Google call, recovery included');
    }

    // And a recovery stays on the organizer and the personal calendars alone.
    const { google, ids } = await proposal();
    cancelCopy(google, ids);
    const sync = await updateHoldGoogleEvents(ids, APPROVED, deps(google));
    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    assert.ok(google.calls.every(call => call.calendar !== PUBLIC_DTC_EVENTS_CALENDAR));
    assert.ok(writes(google.calls).every(call => !JSON.stringify(call.body || {}).includes(PUBLIC_DTC_EVENTS_CALENDAR)));
    assert.deepEqual([...google.calendars.keys()].sort(), [COPY, HOLD_ORGANIZER].sort());
  });
});
