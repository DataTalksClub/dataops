/**
 * When a Cards table stream record starts a website sync.
 *
 * The stream delivers every write of a published Card (filter: NewImage has
 * `publicSite`). Only a change to an input of the public projection, the first
 * Publish, or an explicit nudge (Retry, a finished cover render, a batch
 * continuation) dispatches the worker. The worker's own bookkeeping, the
 * listing identity it records and its Event page link, does not, so a sync
 * never triggers itself; internal fields (description, notes, guests, tasks)
 * never do either.
 */
type AttributeValue = { S?: string; N?: string; BOOL?: boolean; NULL?: boolean; M?: Record<string, AttributeValue>; L?: AttributeValue[]; SS?: string[]; NS?: string[] };
type Image = Record<string, AttributeValue> | undefined;

function plain(value: AttributeValue | undefined): unknown {
  if (!value) return undefined;
  if (value.S !== undefined) return value.S;
  if (value.N !== undefined) return Number(value.N);
  if (value.BOOL !== undefined) return value.BOOL;
  if (value.NULL) return null;
  if (value.M) return Object.fromEntries(Object.entries(value.M).map(([key, entry]) => [key, plain(entry)]));
  if (value.L) return value.L.map(plain);
  if (value.SS) return [...value.SS];
  if (value.NS) return value.NS.map(Number);
  return undefined;
}

const EVENT_PAGE = /^https:\/\/(?:prod\.)?datatalks\.club\/events\/[1-9]\d*\//;

function triggerKey(image: Image, withEventPage: boolean): string {
  const field = (name: string) => plain(image?.[name]);
  const site = (field('publicSite') || {}) as Record<string, unknown>;
  const time = (field('eventTime') || {}) as Record<string, unknown>;
  const links = [...((field('cardLinks') as Array<{ url?: string }>) || []), ...((field('references') as Array<{ url?: string }>) || [])];
  return JSON.stringify([
    field('status'), field('title'), field('publicDescription'), field('publicSpeakers'), field('sponsored'), field('templateId'),
    time.startIso, time.endIso, time.timeZone, time.status,
    site.requestedAt, site.nudgedAt,
    // Before the listing is bound, its Event page link decides which event is adopted.
    withEventPage ? links.map((link) => link?.url).filter((url) => typeof url === 'string' && EVENT_PAGE.test(url)) : null,
  ]);
}

/** The Card id to sync for this stream record, or null. */
export function siteDispatchCardId(record: { eventName?: string; dynamodb?: { NewImage?: Image; OldImage?: Image } }): string | null {
  const next = record.dynamodb?.NewImage;
  if (!next?.publicSite?.M || (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY')) return null;
  const id = next.id?.S ?? next.PK?.S?.replace(/^CARD#/, '');
  if (!id || !/^[A-Za-z0-9-]{1,80}$/.test(id)) return null;
  const withEventPage = !next.publicSite.M.siteEventId?.S;
  if (record.eventName === 'MODIFY' && triggerKey(record.dynamodb?.OldImage, withEventPage) === triggerKey(next, withEventPage)) return null;
  return id;
}
