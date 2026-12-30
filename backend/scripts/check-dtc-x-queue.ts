import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { berlinToday, type PromoUnit } from '../src/promotion/model';
import { platformPosts, xPostOverages } from '../src/promotion/platformCopy';
import { X_POST_LIMITS } from '../src/promotion/platforms';
import { typefullySchedule, typefullySet, type TypefullyDraftRecord } from '../src/promotion/typefully';

const setId = '182343';
const now = new Date();
const scannedAt = now.toISOString();
const reportPath = resolve(process.argv[2] ?? '.tmp/reports/dtc-x-queue.json');
const report = {
  scannedAt,
  socialSetId: setId,
  limit: X_POST_LIMITS[setId],
  counts: { dataOpsUnits: 0, dataOpsWithCopy: 0, typefullyScheduled: 0, typefullyPlanned: 0, typefullyDetailsRead: 0, typefullyWithX: 0 },
  flags: [] as Flag[],
  errors: [] as string[],
};
type Flag = ReturnType<typeof xPostOverages>[number] & {
  source: 'DataOps' | 'Typefully';
  draftId: string | null;
  unitId: string | null;
  unitStatus?: PromoUnit['status'];
  scheduledAt: string | null;
  plannedDate?: string;
  recorded?: 'commented' | 'already-commented' | 'report';
};

function cli<T>(command: string, ...args: string[]): T {
  try {
    return JSON.parse(execFileSync(command, args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 45_000,
    })) as T;
  } catch (error) {
    // Surface command failures without including draft JSON or CLI arguments containing copy.
    const failure = error as { status?: number; code?: string };
    throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed (${failure.status ?? failure.code ?? 'invalid JSON'})`);
  }
}

function scanUnits(): PromoUnit[] {
  const { units } = cli<{ units: PromoUnit[] }>('dataops', 'promotion', 'units', '--json');
  for (const unit of units) {
    if (typefullySet(unit.channel) !== setId || !unit.platforms?.includes('x') || unit.typefully?.publishedUrls?.x ||
        unit.status === 'published' || unit.status === 'rejected') continue;
    const draftId = unit.typefully?.socialSetId === setId ? unit.typefully.draftId ?? null : null;
    const confirmedAt = unit.typefully?.scheduledAt || unit.externalSchedule?.scheduledAt;
    if (confirmedAt ? Date.parse(confirmedAt) <= now.getTime() : unit.plannedDate < berlinToday(now)) continue;
    if (!confirmedAt && !unit.plannedTime && unit.status !== 'approved' && unit.status !== 'scheduled') continue;
    try {
      // The scheduled timestamp wins; use the unit's Berlin plan for pending local copy.
      const scheduledAt = confirmedAt || (unit.plannedTime ? typefullySchedule(unit, scannedAt) : null);
      report.counts.dataOpsUnits++;
      if (!unit.body) continue;
      const posts = platformPosts(unit.body, unit.platforms).x;
      report.counts.dataOpsWithCopy++;
      for (const over of xPostOverages(setId, posts)) {
        report.flags.push({
          source: 'DataOps', unitId: unit.id, unitStatus: unit.status, draftId, scheduledAt, plannedDate: unit.plannedDate, ...over,
        });
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'typefully_time_passed') {
        report.errors.push(`DataOps unit ${unit.id}: could not read X copy or schedule (${(error as { code?: string }).code ?? 'invalid data'})`);
      }
    }
  }
  return units;
}

function scanTypefully(units: PromoUnit[]): void {
  const linked = new Map(units.filter((unit) => unit.typefully?.socialSetId === setId && unit.typefully.draftId)
    .map((unit) => [unit.typefully!.draftId!, unit.id]));
  for (const status of ['scheduled', 'planned'] as const) {
    try {
      const { count, results } = cli<{ count: number; results: TypefullyDraftRecord[] }>(
        'dapier', 'typefully', 'drafts', '--social-set-id', setId, '--status', status,
      );
      if (count !== results.length || new Set(results.map(({ id }) => id)).size !== count) {
        throw new Error(`Incomplete or duplicate Typefully ${status} listing`);
      }
      report.counts[status === 'scheduled' ? 'typefullyScheduled' : 'typefullyPlanned'] = count;
      for (const listed of results) {
        // A planned row without a future slot is outside the publication schedule.
        if (status === 'planned' && !(Date.parse(listed.scheduled_date ?? '') > now.getTime())) continue;
        const draftId = String(listed.id);
        try {
          const draft = cli<TypefullyDraftRecord>('dapier', 'typefully', 'draft', draftId, '--social-set-id', setId);
          if (!draft.platforms || draft.id !== listed.id) throw new Error('incomplete detail');
          report.counts.typefullyDetailsRead++;
          if (draft.status !== 'scheduled' && draft.status !== 'planned') continue;
          const x = draft.platforms.x;
          if (!x?.enabled || draft.x_published_url) continue;
          const scheduledAt = draft.scheduled_date;
          if (!Array.isArray(x.posts) || !scheduledAt || !Number.isFinite(Date.parse(scheduledAt))) {
            throw new Error('missing posts or schedule');
          }
          report.counts.typefullyWithX++;
          for (const over of xPostOverages(setId, x.posts.map((post) => post.text ?? ''))) {
            report.flags.push({ source: 'Typefully', draftId, unitId: linked.get(draftId) ?? null, scheduledAt, ...over });
          }
        } catch {
          report.errors.push(`Typefully draft ${draftId} at ${listed.scheduled_date ?? 'unknown time'}: could not verify X copy and schedule`);
        }
      }
    } catch (error) {
      report.errors.push(String(error));
    }
  }
}

function recordFlags(): void {
  const units = new Map<string, Flag[]>();
  for (const flag of report.flags) {
    flag.recorded = 'report';
    if (flag.unitId) units.set(flag.unitId, [...(units.get(flag.unitId) || []), flag]);
  }
  for (const [unitId, flags] of units) {
    try {
      const { unit } = cli<{ unit: PromoUnit }>('dataops', 'promotion', 'show', unitId, '--json');
      const comments = new Set(unit.comments?.map(({ body }) => body));
      for (const flag of flags) {
        const when = flag.scheduledAt ?? `${flag.plannedDate} (Berlin, time unset)`;
        const body = `DTC X queue check (${flag.source}): draft ${flag.draftId ?? 'pending creation'}, scheduled/planned ${when}. X post ${flag.post} is ${flag.length} characters (limit ${flag.limit}).`;
        if (comments.has(body)) {
          flag.recorded = 'already-commented';
          continue;
        }
        const result = cli<{ unit: PromoUnit }>('dataops', 'promotion', 'comment', unitId, '--body', body, '--version', String(unit.version), '--json');
        unit.version = result.unit.version;
        comments.add(body);
        flag.recorded = 'commented';
      }
    } catch (error) {
      report.errors.push(`Could not record all flags on DataOps unit ${unitId}: ${String(error)}`);
    }
  }
}

let units: PromoUnit[] = [];
try {
  units = scanUnits();
} catch (error) {
  report.errors.push(String(error));
}
scanTypefully(units);
recordFlags();
mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify({ reportPath, ...report }, null, 2));
process.exitCode = report.errors.length ? 2 : report.flags.length ? 1 : 0;
