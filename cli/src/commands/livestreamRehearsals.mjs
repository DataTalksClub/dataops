import { UsageError } from '../errors.mjs';
import { apiFor } from '../session.mjs';
import { enc, fields, optionalString, positional, required } from '../format.mjs';

export const summary = 'Prepare isolated Unlisted livestream rehearsals (tests only)';

export const help = `dataops livestream-rehearsals - isolated Unlisted rehearsals for tests (never public, never an audience)

Usage
  dataops livestream-rehearsals create --scheduled-start ISO8601 [--title '... test ...'] [--zoom-meeting ID] [--key KEY]
                                                Create (or reuse by --key) an isolated Unlisted rehearsal via
                                                datatalks.club; no live start, no emails, no public listing
  dataops livestream-rehearsals show <id-or-key>
                                                Read-only status: scheduled time, room, provider state, verified
                                                watch link; polling never starts the stream or writes the provider
  dataops livestream-rehearsals finish <id-or-key>
                                                Normal end that keeps the original Unlisted YouTube replay;
                                                there is no delete for rehearsal videos

Notes
  Creation is always Unlisted from the first provider request. The title must
  contain 'test'. Reuse --key for a safe retry: the same key returns the same
  rehearsal. The stream counts as ready only when the provider confirms the
  same Unlisted broadcast carries the test poster; use the Ready row before
  any host start. Finishing preserves the replay link.
`;

const ZOOM_ID = /^\d{9,12}$/;
const KEY = /^[A-Za-z0-9:._-]{1,128}$/;

function ref(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new UsageError('A rehearsal id or --key is required.');
  return text;
}

function printRehearsal(view, io) {
  const rehearsal = view.rehearsal;
  const stored = view.stored;
  fields(io, [
    ['Id', rehearsal.id],
    ['Key', rehearsal.idempotencyKey || stored?.idempotencyKey],
    ['State', rehearsal.state],
    ['Ready', rehearsal.ready ? 'yes' : 'no'],
    ['Privacy', rehearsal.privacy],
    ['Provider privacy', rehearsal.providerPrivacy],
    ['Scheduled', rehearsal.scheduledStart],
    ['Zoom meeting', rehearsal.zoomMeetingId],
    ['Zoom link', rehearsal.zoomJoinUrl],
    ['Zoom streaming', rehearsal.zoomLivestreamConfigured ? 'configured' : 'pending'],
    ['Watch', rehearsal.watchUrl],
    ['Watch ready', rehearsal.watchReady],
    ['Poster', rehearsal.thumbnailSet ? 'set' : 'pending'],
    ['Prepared', rehearsal.preparedAt],
    ['Live since', rehearsal.liveAt],
    ['Finished', rehearsal.finishedAt],
    ['Replay', rehearsal.finishedAt ? rehearsal.watchUrl : ''],
    ['Last error', rehearsal.lastError ? `${rehearsal.lastError.message} (${rehearsal.lastError.code})` : ''],
    ['Replayed', view.replayed ? 'reused existing rehearsal' : ''],
  ]);
  if (!rehearsal.ready) io.print('Not ready: wait for prepared + Unlisted readback + poster before any host start.');
}

export async function create(args, io) {
  const scheduledStart = required(args, 'scheduledStart', 'scheduled-start');
  const when = Date.parse(scheduledStart);
  if (!Number.isFinite(when)) throw new UsageError('--scheduled-start must be ISO8601.');
  if (when <= Date.now()) throw new UsageError('--scheduled-start must be in the future.');
  const title = optionalString(args, 'title') ?? 'DataOps livestream rehearsal test';
  if (!/test/i.test(title)) throw new UsageError("The title must contain 'test' (rehearsals are tests only).");
  const zoom = optionalString(args, 'zoomMeeting');
  const zoomMeetingId = zoom === undefined ? undefined : zoom.replace(/[\s-]/g, '');
  if (zoomMeetingId && !ZOOM_ID.test(zoomMeetingId)) throw new UsageError('--zoom-meeting must be a 9-12 digit Zoom meeting id.');
  const key = optionalString(args, 'key');
  if (key !== undefined && !KEY.test(key)) throw new UsageError('--key must match [A-Za-z0-9:._-]{1,128}; reuse it for a safe retry.');
  const api = apiFor(args);
  const body = { idempotency_key: key ?? `dataops-rehearsal-${new Date(when).toISOString()}`, scheduled_start: new Date(when).toISOString(), title };
  if (zoomMeetingId !== undefined) body.zoom_meeting_id = zoomMeetingId || null;
  const result = await api.post('/api/livestream-rehearsals', body);
  if (!args.json) printRehearsal(result, io);
  return result;
}

export async function show(args, io) {
  const target = ref(positional(args, 0, 'dataops livestream-rehearsals show <id-or-key>'));
  const api = apiFor(args);
  const result = await api.get(`/api/livestream-rehearsals/${enc(target)}`);
  if (!args.json) printRehearsal(result, io);
  return result;
}

export async function finish(args, io) {
  const target = ref(positional(args, 0, 'dataops livestream-rehearsals finish <id-or-key>'));
  const api = apiFor(args);
  const result = await api.post(`/api/livestream-rehearsals/${enc(target)}/finish`, {});
  if (!args.json) printRehearsal(result, io);
  return result;
}

export const commands = { create, show, finish };
