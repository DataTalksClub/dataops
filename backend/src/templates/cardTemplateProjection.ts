import type {
  CardLink,
  TaskDefinition,
  Template,
  TemplateCardDefinitionSnapshot,
  TemplateTaskDefinitionSnapshot,
} from '../types';
import type { AssignmentPolicy } from '../db/workspaceSettings';
import type { EpisodeStageRefs } from '../podcast/cardStatus';
import { cardCountValues, expandTaskDefinitions } from './repeatedTasks';

type Dict = Record<string, unknown>;

function copy<T>(value: T): T {
  return structuredClone(value);
}

function withoutUndefined<T extends Dict>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}

export function dateFromTemplateOffset(anchorDate: string, offsetDays: number): string {
  const anchor = new Date(`${anchorDate}T00:00:00Z`);
  anchor.setUTCDate(anchor.getUTCDate() + offsetDays);
  return anchor.toISOString().split('T')[0];
}

/**
 * The Card date a Task definition counts its offset from: the cohort START
 * (`anchorDate`) by default, or the cohort END (`endDate`) when the
 * definition anchors to END. Fails loudly when an END-anchored definition
 * meets a Card without an END date instead of silently dating closeout work
 * from START.
 */
export function templateAnchorDate(
  definition: Pick<TaskDefinition, 'refId' | 'anchor'>,
  anchorDate: string,
  endDate?: string,
): string {
  if (definition.anchor !== 'end') return anchorDate;
  if (!endDate) {
    throw new Error(
      `Template Task ${definition.refId} is anchored to the cohort END date but the Card has no endDate`,
    );
  }
  return endDate;
}

/**
 * The task definitions a Card with these optional groups and counts holds:
 * the selected definitions with repeated ones expanded into numbered
 * instances (`templates/repeatedTasks.ts`), each carrying its `order`.
 */
export function selectedTaskDefinitions(
  template: Template,
  selectedGroups?: readonly string[],
  counts: Record<string, number> = cardCountValues(template),
  retained?: ReadonlyMap<string, ReadonlySet<number>>,
  excludedRefs?: readonly string[],
): TaskDefinition[] {
  const selected = new Set(selectedGroups || []);
  const definitions = (template.taskDefinitions || [])
    .filter((definition) => !definition.optionalGroup || selected.has(definition.optionalGroup));
  return expandTaskDefinitions(withoutExcludedDefinitions(definitions, excludedRefs), counts, retained);
}

/**
 * The definitions minus `excludedRefs`. A kept definition that depended on
 * an excluded one depends on that one's own prerequisites instead (followed
 * through chains of excluded definitions), so the order of the work stays.
 */
export function withoutExcludedDefinitions(
  definitions: readonly TaskDefinition[],
  excludedRefs?: readonly string[],
): TaskDefinition[] {
  const excluded = new Set(excludedRefs || []);
  if (excluded.size === 0) return [...definitions];
  const byRef = new Map(definitions.map((definition) => [definition.refId, definition]));
  const expand = (ref: string, seen: Set<string>): string[] => {
    if (!excluded.has(ref)) return [ref];
    if (seen.has(ref)) return [];
    seen.add(ref);
    return (byRef.get(ref)?.dependsOn || []).flatMap((next) => expand(next, seen));
  };
  return definitions
    .filter((definition) => !excluded.has(definition.refId))
    .map((definition) => {
      if (!definition.dependsOn?.some((ref) => excluded.has(ref))) return definition;
      const dependsOn = [...new Set(definition.dependsOn.flatMap((ref) => expand(ref, new Set())))];
      const { dependsOn: _excluded, ...rest } = definition;
      return dependsOn.length > 0 ? { ...rest, dependsOn } : rest;
    });
}

/** The Template's episode stage Tasks by stage, or undefined when it marks none. */
function episodeStageRefs(template: Template): EpisodeStageRefs | undefined {
  const refs: EpisodeStageRefs = {};
  for (const definition of template.taskDefinitions || []) {
    if (definition.episodeStage) refs[definition.episodeStage] = definition.refId;
  }
  return Object.keys(refs).length > 0 ? refs : undefined;
}

export function templateCardDefinitionSnapshot(
  template: Template,
  taskRefs: readonly string[],
): TemplateCardDefinitionSnapshot {
  return withoutUndefined({
    tags: copy(template.tags || []),
    sourceDocIds: copy(template.sourceDocIds || []),
    references: copy(template.references || []),
    cardLinkDefinitions: copy(template.cardLinkDefinitions || []),
    taskRefs: [...new Set(taskRefs)].sort(),
    episodeStages: episodeStageRefs(template),
    eventPolicy: template.eventPolicy === undefined ? undefined : copy(template.eventPolicy),
    guestIntake: template.guestIntake === undefined ? undefined : copy(template.guestIntake),
  });
}

/**
 * The fields that tie a Card to the Template it was instantiated from: the
 * Template version and definition it was created at, and the optional groups
 * and task refs it accounts for. Every Card carries them.
 */
export function templateLinkage(
  template: Template,
  selectedGroups: readonly string[] = [],
  counts: Record<string, number> = cardCountValues(template),
  taskRefs: readonly string[] = selectedTaskDefinitions(template, selectedGroups, counts).map(({ refId }) => refId),
): Dict {
  return withoutUndefined({
    templateId: template.id,
    templateVersion: template.version,
    templateSourceRevision: template.sourceRevision,
    templateDefinitionSnapshot: templateCardDefinitionSnapshot(template, taskRefs),
    selectedOptionalGroups: [...new Set(selectedGroups)],
    counts: Object.keys(counts).length > 0 ? { ...counts } : undefined,
  });
}

/** Card fields a Card instantiated from `template` with these optional groups starts with. */
export function templateCardProjection(template: Template, selectedGroups: readonly string[] = []): Dict {
  const linkage = templateLinkage(template, selectedGroups);
  const snapshot = linkage.templateDefinitionSnapshot as TemplateCardDefinitionSnapshot;
  const cardLinks: CardLink[] = snapshot.cardLinkDefinitions.map(({ name }) => ({ name, url: '' }));
  return withoutUndefined({
    tags: copy(snapshot.tags),
    sourceDocIds: copy(snapshot.sourceDocIds),
    references: copy(snapshot.references),
    cardLinks,
    ...linkage,
  });
}

export function templateTaskDefinitionSnapshot(
  template: Template,
  definition: TaskDefinition,
  order: number,
  anchorDate: string,
  endDate?: string,
): TemplateTaskDefinitionSnapshot {
  if (
    definition.stageOnComplete !== undefined
    && !['preparation', 'announced', 'after-event'].includes(definition.stageOnComplete)
  ) {
    throw new Error(`Template Task ${definition.refId} has invalid stageOnComplete`);
  }
  const offsetDays = definition.offsetDays || 0;
  const taskOrder = definition.order ?? order;
  const resolvedAnchorDate = templateAnchorDate(definition, anchorDate, endDate);
  // Trello-imported definitions bake the checklist name into the description
  // as "[Checklist] Task". Split it off so instantiated Tasks store the tag
  // in `tags` and keep a clean description.
  const leadingTag = /^\[([^\[\]]{1,40})\]\s*/.exec(definition.description || '');
  const cleanDescription = leadingTag && definition.description.slice(leadingTag[0].length).trim()
    ? definition.description.slice(leadingTag[0].length).trim()
    : definition.description;
  const combinedTags = [
    ...(template.tags || []),
    ...((definition as { tags?: string[] }).tags || []),
    ...(leadingTag ? [leadingTag[1].trim()] : []),
  ];
  // These analytics are only available in the authenticated platform UIs.
  // Enforce the requirement even when the Card uses a pinned definition.
  const requiresNewsletterAnalyticsBrowser =
    (template.type === 'newsletter' || template.type === 'newsletter-standalone')
    && (definition.refId === 'collect-x-stats' || definition.refId === 'collect-linkedin-stats');
  return withoutUndefined({
    description: cleanDescription,
    date: dateFromTemplateOffset(resolvedAnchorDate, offsetDays),
    templateOffsetDays: offsetDays,
    templateAnchor: (definition.anchor === 'end' ? 'end' : undefined) as 'end' | undefined,
    templateTaskOrder: taskOrder,
    isMilestone: definition.isMilestone,
    stageOnComplete: definition.stageOnComplete,
    assigneeId: definition.assigneeId,
    instructionsUrl: definition.instructionsUrl,
    instructionDocId: definition.instructionDocId,
    instructionStepId: definition.instructionStepId,
    phase: definition.phase,
    requires: definition.requires ? copy(definition.requires) : undefined,
    browserRequirement: requiresNewsletterAnalyticsBrowser ? 'required' : definition.browserRequirement,
    dependsOnRefs: definition.dependsOn?.length ? [...definition.dependsOn] : undefined,
    validation: definition.validation ? copy(definition.validation) : undefined,
    requiredLinkName: definition.requiredLinkName,
    requiresFile: definition.requiresFile,
    requiresCalendarInvite: definition.requiresCalendarInvite,
    proofRequirement: definition.proofRequirement ? copy(definition.proofRequirement) : undefined,
    tags: combinedTags.length ? combinedTags : undefined,
    sourceDocIds: template.sourceDocIds?.length ? copy(template.sourceDocIds) : undefined,
  });
}

/**
 * Template dependencies name `refId`s; a Task stores the ids of the Tasks that
 * carry those refs on its own Card. A ref with no Task is a definition the
 * Card did not instantiate, which Template validation rules out.
 */
export function resolveDependencyIds(
  taskRef: string,
  dependsOnRefs: readonly string[] | undefined,
  taskIdsByRef: ReadonlyMap<string, string>,
): string[] {
  return (dependsOnRefs || []).map((ref) => {
    const id = taskIdsByRef.get(ref);
    if (!id) throw new Error(`Template Task ${taskRef} depends on ${ref}, which this Card has no Task for`);
    return id;
  });
}

export function templateTaskProjection(
  template: Template,
  definition: TaskDefinition,
  order: number,
  anchorDate: string,
  cardId: string,
  assignment: AssignmentPolicy,
  taskIdsByRef: ReadonlyMap<string, string>,
  endDate?: string,
): Dict {
  const snapshot = templateTaskDefinitionSnapshot(template, definition, order, anchorDate, endDate);
  const { dependsOnRefs, ...definitionFields } = snapshot;
  const dependsOn = resolveDependencyIds(definition.refId, dependsOnRefs, taskIdsByRef);
  // The snapshot keeps only a person the Template itself names for this Task;
  // anything else, or a named person who has since left, goes to the
  // workspace default assignee of the day.
  const assigneeId = assignment.assigneeFor(snapshot.assigneeId) || undefined;
  return {
    ...copy(definitionFields),
    ...(assigneeId ? { assigneeId } : {}),
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
    cardId,
    templateId: template.id,
    source: 'template',
    templateTaskRef: definition.refId,
    templateVersion: template.version,
    ...(template.sourceRevision ? { templateSourceRevision: template.sourceRevision } : {}),
    templateDefinitionSnapshot: snapshot,
    status: 'todo',
    ...(definition.artifactRefs?.length ? { artifactRefs: copy(definition.artifactRefs) } : {}),
    ...(definition.auditEventRefs?.length ? { auditEventRefs: copy(definition.auditEventRefs) } : {}),
    ...(definition.intakeRefs?.length ? { intakeRefs: copy(definition.intakeRefs) } : {}),
  };
}
