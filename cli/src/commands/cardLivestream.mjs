import { UsageError } from '../errors.mjs';
import { apiFor } from '../session.mjs';
import { enc, fields, optionalString, positional } from '../format.mjs';

const USAGE = 'dataops cards livestream <card-id> [--mode off|auto|manual] [--privacy public|unlisted] [--zoom-meeting ID|event] [--retry]';
const MODES = ['off', 'auto', 'manual'];
const PRIVACY = ['public', 'unlisted'];

/**
 * The livestream opt-in of an event Card. The Card stores only the opt-in
 * (mode, privacy, optional Zoom meeting override); datatalks.club runs the
 * livestream and its schedule, and this shows its state read back.
 * No flag shows status. `--zoom-meeting event` drops the override, so the
 * meeting of the event's own Zoom link is used.
 */
export async function livestream(args, io) {
  const cardId = positional(args, 0, USAGE);
  const mode = optionalString(args, 'mode');
  const privacy = optionalString(args, 'privacy');
  const zoom = optionalString(args, 'zoomMeeting');
  if (mode !== undefined && !MODES.includes(mode)) throw new UsageError(`--mode must be one of ${MODES.join(', ')}.`);
  if (privacy !== undefined && !PRIVACY.includes(privacy)) throw new UsageError(`--privacy must be one of ${PRIVACY.join(', ')}.`);
  const zoomId = zoom === undefined ? undefined : zoom === 'event' ? null : zoom.replace(/[\s-]/g, '');
  if (zoomId && !/^\d{9,12}$/.test(zoomId)) throw new UsageError('--zoom-meeting must be a Zoom meeting ID of 9 to 12 digits, or "event".');
  const setting = mode !== undefined || privacy !== undefined || zoom !== undefined;
  if (setting && args.retry) throw new UsageError('Use --retry on its own.');

  const api = apiFor(args);
  const route = `/api/cards/${enc(cardId)}/livestream`;
  let result;
  if (args.retry) result = await api.post(route, { action: 'retry' });
  else if (setting) {
    const { card } = await api.get(`/api/cards/${enc(cardId)}`);
    const body = { action: 'set', expectedVersion: card.version };
    if (mode !== undefined) body.mode = mode;
    if (privacy !== undefined) body.privacy = privacy;
    if (zoom !== undefined) body.zoomMeetingId = zoomId;
    result = await api.post(route, body);
  } else result = await api.get(route);
  if (!args.json) printLivestream(result.livestream, io);
  return result;
}

function printLivestream(view, io) {
  const site = view.website?.available ? view.website : null;
  const meeting = view.config.zoomMeetingId
    ? `${view.config.zoomMeetingId} (${view.config.zoomMeetingSource === 'override' ? 'override' : 'from the event Zoom link'})`
    : 'none';
  fields(io, [
    ['Mode', view.config.mode],
    ['Privacy', view.config.mode === 'off' ? '' : view.config.privacy],
    ['Zoom meeting', view.config.mode === 'off' ? '' : meeting],
    ['Sync', view.sync ? `${view.sync.status}${view.sync.message ? ` - ${view.sync.message}` : ''}` : ''],
    ['Website', site ? (site.stateLabel || site.state) : view.website ? `unavailable - ${view.website.message}` : 'no datatalks.club event yet'],
    ['Watch', site?.watchUrl],
    ['Studio', site?.studioPageUrl || site?.studioUrl],
    ['Prepares', site?.prepareAt],
    ['Live since', site?.liveAt],
    ['Last error', site?.lastError ? `${site.lastError.message} (${site.lastError.code})` : ''],
  ]);
  if (view.closed) io.print('This Card is closed or its event was released; it does not stream.');
}
