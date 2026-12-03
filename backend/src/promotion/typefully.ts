import { civilToUtc } from '../relativeDates';
import { readRuntimeSecret } from '../secrets/reader';
import { PromotionError, type PromoChannel, type PromoTypefully, type PromoUnit } from './model';

const targets: Partial<Record<PromoChannel, [string, string[]]>> = {
  'alexey-x': ['188312', ['x']],
  'alexey-linkedin': ['188312', ['linkedin']],
  'alexey-threads': ['188312', ['threads']],
  'alexey-substack-notes': ['188312', ['substack']],
  'alexey-social': ['188312', ['x', 'linkedin']],
  'dtc-x': ['182343', ['x']],
  'dtc-linkedin': ['182343', ['linkedin']],
  'dtc-social': ['182343', ['x', 'linkedin']],
};

export const typefullyTarget = (channel: PromoChannel) => targets[channel];

/** Inbound sync can replace the linked ID without granting write access to the replacement. */
export function managedTypefully(unit: PromoUnit): boolean {
  const draft = unit.typefully;
  return Boolean(draft?.draftId && draft.draftId === draft.managedDraftId && draft.socialSetId === targets[unit.channel]?.[0]);
}

const berlinClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function typefullySchedule(unit: PromoUnit, now: string): string | null {
  if (!unit.plannedTime) return null;
  const at = civilToUtc(unit.plannedDate, unit.plannedTime, 'Europe/Berlin');
  if (berlinClock.format(new Date(at)) !== `${unit.plannedDate} ${unit.plannedTime}` ||
      berlinClock.format(new Date(Date.parse(at) - 3600000)) === `${unit.plannedDate} ${unit.plannedTime}`) {
    throw new PromotionError(400, 'invalid_typefully_time', 'Choose an unambiguous Berlin time outside the daylight-saving transition');
  }
  if (Date.parse(at) <= Date.parse(now)) {
    throw new PromotionError(409, 'typefully_time_passed', 'Choose a future planned time before scheduling in Typefully');
  }
  return at;
}

async function apiKey(): Promise<string> {
  if (process.env.TYPEFULLY_API_KEY?.trim()) return process.env.TYPEFULLY_API_KEY.trim();
  try {
    const key = await readRuntimeSecret('social.typefully-api-key');
    if (key?.trim()) return key.trim();
  } catch {
    // The portal response must never include credential values or SDK errors.
  }
  throw new PromotionError(503, 'typefully_credentials_missing', 'The Typefully API key is unavailable');
}

interface DraftResponse {
  id: number;
  status: string;
  scheduled_date?: string | null;
}

export async function openTypefully() {
  const token = await apiKey();
  async function draftRequest(method: string, setId: string, id?: string, payload?: object): Promise<DraftResponse | null> {
    const url = `https://api.typefully.com/v2/social-sets/${setId}/drafts${id ? `/${encodeURIComponent(id)}` : ''}`;
    try {
      const result = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (method === 'DELETE' && (result.ok || result.status === 404)) return null;
      if (!result.ok) {
        throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed (HTTP ${result.status})`);
      }
      const draft = await result.json() as DraftResponse;
      if (!Number.isSafeInteger(draft?.id) || draft.id < 1 || (id && String(draft.id) !== id)) {
        throw new Error('Invalid draft ID');
      }
      return draft;
    } catch (error) {
      if (error instanceof PromotionError) throw error;
      throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} could not confirm the draft`);
    }
  }

  function copyPayload(unit: PromoUnit, platforms: string[]) {
    return {
      draft_title: unit.title,
      platforms: Object.fromEntries(platforms.map((platform) => [platform, {
        enabled: true, posts: [{ text: unit.body }],
      }])),
    };
  }

  return {
    async create(unit: PromoUnit, setId: string, platforms: string[]): Promise<PromoTypefully> {
      // Create inert, then persist its ID before making a scheduling request.
      const draft = await draftRequest('POST', setId, undefined, copyPayload(unit, platforms));
      if (draft?.status !== 'draft' || draft.scheduled_date) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm an unscheduled draft');
      }
      const id = String(draft.id);
      return { socialSetId: setId, draftId: id, managedDraftId: id, syncedAt: new Date().toISOString() };
    },
    async update(link: PromoTypefully, at: string | null, unit?: PromoUnit, platforms: string[] = []): Promise<PromoTypefully> {
      const draft = await draftRequest('PATCH', link.socialSetId!, link.draftId!, {
        ...(unit ? copyPayload(unit, platforms) : {}),
        publish_at: at,
      });
      if (!draft || (at ? draft.status !== 'scheduled' || Date.parse(draft.scheduled_date || '') !== Date.parse(at)
        : draft.status !== 'draft' || draft.scheduled_date)) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm the requested draft schedule');
      }
      const { scheduledAt: _previous, ...rest } = link;
      return { ...rest, ...(at ? { scheduledAt: at } : {}), syncedAt: new Date().toISOString() };
    },
    async remove(link: PromoTypefully): Promise<void> {
      await draftRequest('DELETE', link.socialSetId!, link.draftId!);
    },
  };
}
