import { readFileSync } from 'node:fs';
import { UsageError } from '../errors.mjs';
import { apiFor } from '../session.mjs';
import { enc, optionalString, positional } from '../format.mjs';

const USAGE = 'dataops cards public <card-id> [--description TEXT | --description-file FILE] [--speakers SHORT=PERSON[,SHORT=PERSON]] [--publish | --retry | --check] [--wait]';
const PENDING = ['queued', 'syncing'];

/**
 * The Public event of a Card on datatalks.club: set its public fields, publish
 * once, read status, retry, or --check the Card against its website event
 * (read-only; for a linked Event page this is the exact adoption preflight).
 * The description is saved exactly as given: whitespace can be part of an
 * adopted website text; an all-blank value clears it.
 */
export async function publicEvent(args, io) {
  const cardId = positional(args, 0, USAGE);
  const api = apiFor(args);
  const base = `/api/cards/${enc(cardId)}`;
  if ([args.publish, args.retry, args.check].filter(Boolean).length > 1) throw new UsageError('Use one of --publish, --retry or --check.');
  const file = optionalString(args, 'descriptionFile');
  const text = optionalString(args, 'description');
  if (file && text) throw new UsageError('Use --description or --description-file, not both.');
  const speakers = optionalString(args, 'speakers');
  let version;
  if (file || text !== undefined || speakers !== undefined) {
    const { card } = await api.get(base);
    const body = { expectedVersion: card.version };
    if (file || text !== undefined) {
      const exact = file ? readFileSync(file, 'utf8') : text;
      body.publicDescription = exact.trim() ? exact : null;
    }
    if (speakers !== undefined) {
      body.publicSpeakers = speakers.split(',').filter(Boolean).map((pair) => {
        const parts = pair.split('=');
        if (parts.length !== 2 || parts.some((part) => !part.trim())) throw new UsageError('Each speaker must be WEBSITE_SHORT=PERSON, where PERSON is an entry in the Card People list.');
        return { short: parts[0].trim().toLowerCase(), personId: parts[1].trim() };
      });
    }
    version = (await api.put(base, body)).card.version;
  }
  const route = `${base}/public-event`;
  let result;
  if (args.publish) {
    if (version === undefined) version = (await api.get(base)).card.version;
    result = await api.post(route, { action: 'publish', expectedVersion: version });
  } else if (args.retry) result = await api.post(route, { action: 'retry' });
  else result = await api.get(args.check ? `${route}?check=1` : route);
  if (args.wait) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (PENDING.includes(result.publicEvent?.status) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      result = await api.get(route);
    }
  }
  const view = result.publicEvent;
  if (!args.json) {
    if (view.status) io.print(`Public event: ${view.status}${view.message ? ` - ${view.message}` : ''}`);
    else io.print(view.ready ? 'Public event: ready to publish (dataops cards public CARD --publish).' : `Public event: not ready - ${view.blocker?.message}`);
    if (view.publicUrl) io.print(`Listing: ${view.publicUrl}`);
    if (view.progress) io.print(`Cover upload: ${view.progress.uploaded} of ${view.progress.total} parts`);
    if (args.check) printCheck(view.check, io);
  }
  return result;
}

function printCheck(check, io) {
  if (!check) { io.print('Website check: nothing to compare yet (no linked Event page or listing).'); return; }
  if (check.error) { io.print(`Website check failed: ${check.error.message}`); return; }
  io.print(check.ok
    ? `Website check: matches${check.seedDescription ? ' (publishing copies the website description exactly)' : ''}; nothing would be written to the website.`
    : 'Website check: differs; fix these before publishing (nothing was written):');
  for (const entry of check.fields || []) {
    const mark = entry.equal ? 'ok  ' : 'DIFF';
    const detail = entry.equal ? '' : ` card=${JSON.stringify(entry.card ?? null)} site=${JSON.stringify(entry.site ?? null)}`;
    io.print(`  ${mark} ${entry.field}${detail}${entry.note ? ` - ${entry.note}` : ''}`);
  }
}
