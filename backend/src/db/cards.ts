import {
  PutCommand,
  GetCommand,
  UpdateCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { TABLE_CARDS } from './tableNames';
import type { Card } from '../types';
import { readCollectionPage } from './collectionPage';
import { readBatch } from './readBatch';

type ActiveCardStage = 'preparation' | 'announced' | 'after-event';

type CardMutableField = Exclude<
  keyof Card,
  | 'id'
  | 'version'
  | 'taskCount'
  | 'openTaskCount'
  | 'status'
  | 'completedAt'
  | 'completedBy'
  | 'activeStageBeforeCompletion'
  | 'manuallyArchived'
  | 'createdAt'
  | 'updatedAt'
>;

type CardPatch = {
  [Field in CardMutableField]?: Card[Field] | null;
};

interface CardMutation {
  expectedVersion: number;
  patch: CardPatch;
}

type AdditiveCardPatch = (currentCard: Card) => CardPatch;

class CardVersionConflictError extends Error {
  readonly cardId: string;
  readonly expectedVersion: number;

  constructor(cardId: string, expectedVersion: number) {
    super(`Card ${cardId} changed from expected version ${expectedVersion}`);
    this.name = 'CardVersionConflictError';
    this.cardId = cardId;
    this.expectedVersion = expectedVersion;
  }
}

class CardNotFoundError extends Error {
  readonly cardId: string;

  constructor(cardId: string) {
    super(`Card ${cardId} was not found`);
    this.name = 'CardNotFoundError';
    this.cardId = cardId;
  }
}

class CardStatusTransitionError extends Error {
  readonly cardId: string;
  readonly status: string;

  constructor(cardId: string, status: string) {
    super(`Card ${cardId} with status ${status} cannot take that transition`);
    this.name = 'CardStatusTransitionError';
    this.cardId = cardId;
    this.status = status;
  }
}

const ACTIVE_CARD_STAGES = new Set<ActiveCardStage>([
  'preparation',
  'announced',
  'after-event',
]);

function isActiveCardStage(value: unknown): value is ActiveCardStage {
  return typeof value === 'string' && ACTIVE_CARD_STAGES.has(value as ActiveCardStage);
}

/**
 * Every Card is instantiated from a Template. A Card record without the
 * instantiation linkage is rejected on write and on read.
 */
function templateLinkageError(item: Record<string, unknown>): string | null {
  const snapshot = item.templateDefinitionSnapshot as Record<string, unknown> | undefined;
  if (typeof item.templateId !== 'string' || item.templateId.trim().length === 0) return 'templateId';
  if (!Number.isInteger(item.templateVersion) || Number(item.templateVersion) < 1) return 'templateVersion';
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.taskRefs)) return 'templateDefinitionSnapshot';
  if (!Array.isArray(item.selectedOptionalGroups)) return 'selectedOptionalGroups';
  return null;
}

class CardTemplateRequiredError extends Error {
  constructor(readonly cardId: string, readonly field: string) {
    super(`Card ${cardId} must be instantiated from a Template: ${field} is missing`);
    this.name = 'CardTemplateRequiredError';
  }
}

function cardKey(id: string) {
  return { PK: `CARD#${id}`, SK: `CARD#${id}` };
}

/**
 * Strip DynamoDB key attributes (PK, SK) from an item.
 * Kept separate from db/cleanItem: validates canonical Card stage, task counts, version, and title structure.
 */
function cleanItem(item: Record<string, unknown> | undefined): Card | null {
  if (!item) return null;
  const { PK, SK, ...rest } = item;
  const taskCount = typeof rest.taskCount === 'number' ? rest.taskCount : Number.NaN;
  const openTaskCount = typeof rest.openTaskCount === 'number' ? rest.openTaskCount : Number.NaN;
  const version = typeof rest.version === 'number' ? rest.version : Number.NaN;
  const active = rest.status === 'active'
    && isActiveCardStage(rest.stage)
    && (taskCount === 0 || openTaskCount > 0);
  const parked = rest.status === 'parked'
    && isActiveCardStage(rest.stage);
  const manualArchive = rest.status === 'archived'
    && rest.stage === 'done'
    && rest.manuallyArchived === true
    && typeof rest.completedAt === 'string'
    && rest.completedAt.length > 0
    && typeof rest.completedBy === 'string'
    && rest.completedBy.length > 0
    && isActiveCardStage(rest.activeStageBeforeCompletion)
    && Number.isInteger(taskCount)
    && taskCount >= 0
    && Number.isInteger(openTaskCount)
    && openTaskCount >= 0
    && openTaskCount <= taskCount;
  const completed = rest.status === 'archived'
    && rest.stage === 'done'
    && rest.manuallyArchived !== true
    && taskCount > 0
    && openTaskCount === 0
    && typeof rest.completedAt === 'string'
    && rest.completedAt.length > 0
    && typeof rest.completedBy === 'string'
    && rest.completedBy.length > 0
    && isActiveCardStage(rest.activeStageBeforeCompletion);
  if (
    !Number.isInteger(version)
    || version < 1
    || !Number.isInteger(taskCount)
    || taskCount < 0
    || !Number.isInteger(openTaskCount)
    || openTaskCount < 0
    || openTaskCount > taskCount
    || (!active && !parked && !completed && !manualArchive)
  ) {
    throw new Error(`Card ${String(rest.id || PK || 'unknown')} is not in the canonical lifecycle shape`);
  }
  const missingLinkage = templateLinkageError(rest);
  if (missingLinkage) throw new CardTemplateRequiredError(String(rest.id || PK || 'unknown'), missingLinkage);
  if ((active || parked) && (
    rest.completedAt !== undefined
    || rest.completedBy !== undefined
    || rest.activeStageBeforeCompletion !== undefined
    || rest.manuallyArchived !== undefined
  )) {
    throw new Error(`Card ${String(rest.id || PK || 'unknown')} is not in the canonical lifecycle shape`);
  }
  return rest as unknown as Card;
}

/**
 * Create a new card. Generates a UUID, sets createdAt/updatedAt.
 */
function buildCard(
  data: Record<string, unknown>,
  aggregate: { taskCount: number; openTaskCount: number } = { taskCount: 0, openTaskCount: 0 },
): Card {
  const id = typeof data.id === 'string' && data.id.trim().length > 0 ? data.id : crypto.randomUUID();
  const now = new Date().toISOString();

  const item = {
    id,
    createdAt: now,
    updatedAt: now,
    ...data,
    version: 1,
    taskCount: aggregate.taskCount,
    openTaskCount: aggregate.openTaskCount,
    status: 'active',
    stage: isActiveCardStage(data.stage) ? data.stage : 'preparation',
  };

  for (const field of ['completedAt', 'completedBy', 'activeStageBeforeCompletion', 'manuallyArchived']) {
    delete (item as Record<string, unknown>)[field];
  }

  return cleanItem(item) as Card;
}

async function createCard(client: DynamoDBDocumentClient, data: Record<string, unknown>): Promise<Card> {
  const card = buildCard(data);

  await client.send(
    new PutCommand({
      TableName: TABLE_CARDS,
      Item: { ...cardKey(card.id), ...card },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  return card;
}

/**
 * Get a card by id.
 */
async function getCard(client: DynamoDBDocumentClient, id: string): Promise<Card | null> {
  return getCardWithConsistency(client, id, false);
}

async function getCardConsistent(client: DynamoDBDocumentClient, id: string): Promise<Card | null> {
  return getCardWithConsistency(client, id, true);
}

async function getCardWithConsistency(
  client: DynamoDBDocumentClient,
  id: string,
  consistentRead: boolean,
): Promise<Card | null> {
  const result = await client.send(
    new GetCommand({
      TableName: TABLE_CARDS,
      Key: cardKey(id),
      ...(consistentRead ? { ConsistentRead: true } : {}),
    })
  );

  return result.Item ? cleanItem(result.Item as Record<string, unknown>) : null;
}

/**
 * Partial update of a card.
 */
async function updateCard(
  client: DynamoDBDocumentClient,
  id: string,
  mutation: CardMutation,
): Promise<Card> {
  if (!Number.isInteger(mutation.expectedVersion) || mutation.expectedVersion < 1) {
    throw new TypeError('expectedVersion must be an integer greater than or equal to 1');
  }
  const now = new Date().toISOString();
  const forbiddenFields = [
    'PK', 'SK', 'id', 'version', 'taskCount', 'openTaskCount', 'status',
    'completedAt', 'completedBy', 'activeStageBeforeCompletion', 'manuallyArchived',
    'createdAt', 'updatedAt', 'expectedVersion',
  ];
  const suppliedForbiddenField = forbiddenFields.find((field) => Object.hasOwn(mutation.patch, field));
  if (suppliedForbiddenField) throw new TypeError(`${suppliedForbiddenField} is not an allowed Card patch field`);
  if (mutation.patch.stage !== undefined && !isActiveCardStage(mutation.patch.stage)) {
    throw new TypeError('stage must be preparation, announced, or after-event');
  }
  const fields: Record<string, unknown> = { ...mutation.patch, updatedAt: now };

  const expressionParts: string[] = [];
  const removedParts: string[] = [];
  const expressionAttrNames: Record<string, string> = {};
  const expressionAttrValues: Record<string, unknown> = {};

  let i = 0;
  for (const [key, value] of Object.entries(fields)) {
    const nameToken = `#f${i}`;
    expressionAttrNames[nameToken] = key;
    // `null` clears an optional attribute. A cleared field is absent, not
    // stored as an explicit null the readers would then have to interpret.
    if (value === null) {
      removedParts.push(nameToken);
      i++;
      continue;
    }
    const valueToken = `:v${i}`;
    expressionParts.push(`${nameToken} = ${valueToken}`);
    expressionAttrValues[valueToken] = value;
    i++;
  }
  expressionParts.push('#version = :nextVersion');
  expressionAttrNames['#version'] = 'version';
  expressionAttrValues[':expectedVersion'] = mutation.expectedVersion;
  expressionAttrValues[':nextVersion'] = mutation.expectedVersion + 1;
  const conditionParts = ['attribute_exists(PK)', '#version = :expectedVersion'];
  if (mutation.patch.stage !== undefined) {
    // Stage stays operator-owned while a Card is on the board or parked;
    // only a completed Card owns its stage.
    expressionAttrNames['#status'] = 'status';
    expressionAttrValues[':activeStatus'] = 'active';
    expressionAttrValues[':parkedStatus'] = 'parked';
    conditionParts.push('#status IN (:activeStatus, :parkedStatus)');
  }

  try {
    const result = await client.send(new UpdateCommand({
      TableName: TABLE_CARDS,
      Key: cardKey(id),
      UpdateExpression: removedParts.length > 0
        ? `SET ${expressionParts.join(', ')} REMOVE ${removedParts.join(', ')}`
        : `SET ${expressionParts.join(', ')}`,
      ConditionExpression: conditionParts.join(' AND '),
      ExpressionAttributeNames: expressionAttrNames,
      ExpressionAttributeValues: expressionAttrValues,
      ReturnValues: 'ALL_NEW',
    }));

    return cleanItem(result.Attributes as Record<string, unknown>) as Card;
  } catch (error) {
    if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
      throw new CardVersionConflictError(id, mutation.expectedVersion);
    }
    throw error;
  }
}

/**
 * Move a Card between the board and the parked Archive category. Parking
 * keeps the stage and the Task counters; resuming restores the board. Only
 * the stated source status may take the transition: a stale caller sees a
 * version conflict when the Card moved, and a status error when it moved
 * somewhere else first.
 */
async function transitionCardStatus(
  client: DynamoDBDocumentClient,
  id: string,
  expectedVersion: number,
  from: 'active' | 'parked',
  to: 'parked' | 'active',
): Promise<Card> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError('expectedVersion must be an integer greater than or equal to 1');
  }
  const current = await getCardConsistent(client, id);
  if (!current) throw new CardNotFoundError(id);
  if (current.version !== expectedVersion) throw new CardVersionConflictError(id, expectedVersion);
  if (current.status !== from) throw new CardStatusTransitionError(id, current.status);
  const now = new Date().toISOString();
  try {
    const result = await client.send(new UpdateCommand({
      TableName: TABLE_CARDS,
      Key: cardKey(id),
      UpdateExpression: 'SET #status = :nextStatus, #version = :nextVersion, #updatedAt = :now',
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion AND #status = :expectedStatus',
      ExpressionAttributeNames: { '#status': 'status', '#version': 'version', '#updatedAt': 'updatedAt' },
      ExpressionAttributeValues: {
        ':nextStatus': to,
        ':nextVersion': expectedVersion + 1,
        ':now': now,
        ':expectedVersion': expectedVersion,
        ':expectedStatus': from,
      },
      ReturnValues: 'ALL_NEW',
    }));
    return cleanItem(result.Attributes as Record<string, unknown>) as Card;
  } catch (error) {
    if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
    const refreshed = await getCardConsistent(client, id);
    if (!refreshed) throw new CardNotFoundError(id);
    if (refreshed.version !== expectedVersion) throw new CardVersionConflictError(id, expectedVersion);
    throw new CardStatusTransitionError(id, refreshed.status);
  }
}

async function parkCard(client: DynamoDBDocumentClient, id: string, expectedVersion: number): Promise<Card> {
  return transitionCardStatus(client, id, expectedVersion, 'active', 'parked');
}

async function resumeCard(client: DynamoDBDocumentClient, id: string, expectedVersion: number): Promise<Card> {
  const current = await getCardConsistent(client, id);
  if (!current) throw new CardNotFoundError(id);
  // Resume also restores a manually archived (paused) Card: same board return.
  if (current.status === 'archived' && current.manuallyArchived === true) {
    return unarchiveCard(client, id, expectedVersion);
  }
  return transitionCardStatus(client, id, expectedVersion, 'parked', 'active');
}

/**
 * Manually archive a Card with open work remaining: the Card moves to the
 * done Archive shape (stage `done`, completion audit) but keeps its open
 * Tasks restorable. `manuallyArchived` marks the pause so the Task/Card
 * lifecycle never auto-reactivates it; only an explicit unarchive resumes.
 */
async function archiveCard(
  client: DynamoDBDocumentClient,
  id: string,
  expectedVersion: number,
  actorId?: string,
): Promise<Card> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError('expectedVersion must be an integer greater than or equal to 1');
  }
  const current = await getCardConsistent(client, id);
  if (!current) throw new CardNotFoundError(id);
  if (current.version !== expectedVersion) throw new CardVersionConflictError(id, expectedVersion);
  if (current.status !== 'active' && current.status !== 'parked') {
    throw new CardStatusTransitionError(id, current.status);
  }
  const now = new Date().toISOString();
  const previousStage = isActiveCardStage(current.stage) ? current.stage : 'preparation';
  try {
    const result = await client.send(new UpdateCommand({
      TableName: TABLE_CARDS,
      Key: cardKey(id),
      UpdateExpression: 'SET #status = :archived, #stage = :done, #completedAt = :now, #completedBy = :by, #prevStage = :prev, #manual = :manual, #version = :nextVersion, #updatedAt = :now',
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion AND #status IN (:active, :parked)',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#stage': 'stage',
        '#completedAt': 'completedAt',
        '#completedBy': 'completedBy',
        '#prevStage': 'activeStageBeforeCompletion',
        '#manual': 'manuallyArchived',
        '#version': 'version',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':archived': 'archived',
        ':done': 'done',
        ':now': now,
        ':by': actorId || 'system:card-archive',
        ':prev': previousStage,
        ':manual': true,
        ':nextVersion': expectedVersion + 1,
        ':expectedVersion': expectedVersion,
        ':active': 'active',
        ':parked': 'parked',
      },
      ReturnValues: 'ALL_NEW',
    }));
    return cleanItem(result.Attributes as Record<string, unknown>) as Card;
  } catch (error) {
    if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
    const refreshed = await getCardConsistent(client, id);
    if (!refreshed) throw new CardNotFoundError(id);
    if (refreshed.version !== expectedVersion) throw new CardVersionConflictError(id, expectedVersion);
    throw new CardStatusTransitionError(id, refreshed.status);
  }
}

/**
 * Restore a manually archived Card to the board with its Tasks as they were:
 * no Task statuses change, so open work returns to the queues unchanged.
 */
async function unarchiveCard(client: DynamoDBDocumentClient, id: string, expectedVersion: number): Promise<Card> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError('expectedVersion must be an integer greater than or equal to 1');
  }
  const current = await getCardConsistent(client, id);
  if (!current) throw new CardNotFoundError(id);
  if (current.version !== expectedVersion) throw new CardVersionConflictError(id, expectedVersion);
  if (current.status !== 'archived' || current.manuallyArchived !== true) {
    throw new CardStatusTransitionError(id, current.status);
  }
  const restoredStage = isActiveCardStage(current.activeStageBeforeCompletion)
    ? current.activeStageBeforeCompletion
    : 'preparation';
  const now = new Date().toISOString();
  try {
    const result = await client.send(new UpdateCommand({
      TableName: TABLE_CARDS,
      Key: cardKey(id),
      UpdateExpression: 'SET #status = :active, #stage = :stage, #version = :nextVersion, #updatedAt = :now REMOVE #completedAt, #completedBy, #prevStage, #manual',
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion AND #status = :archived',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#stage': 'stage',
        '#version': 'version',
        '#updatedAt': 'updatedAt',
        '#completedAt': 'completedAt',
        '#completedBy': 'completedBy',
        '#prevStage': 'activeStageBeforeCompletion',
        '#manual': 'manuallyArchived',
      },
      ExpressionAttributeValues: {
        ':active': 'active',
        ':stage': restoredStage,
        ':nextVersion': expectedVersion + 1,
        ':now': now,
        ':expectedVersion': expectedVersion,
        ':archived': 'archived',
      },
      ReturnValues: 'ALL_NEW',
    }));
    return cleanItem(result.Attributes as Record<string, unknown>) as Card;
  } catch (error) {
    if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
    const refreshed = await getCardConsistent(client, id);
    if (!refreshed) throw new CardNotFoundError(id);
    if (refreshed.version !== expectedVersion) throw new CardVersionConflictError(id, expectedVersion);
    throw new CardStatusTransitionError(id, refreshed.status);
  }
}

/**
 * Merge a caller-owned additive reference with at most one refetch/remerge.
 */
async function updateCardAdditive(
  client: DynamoDBDocumentClient,
  initialCard: Card,
  buildPatch: AdditiveCardPatch,
): Promise<Card> {
  let currentCard = initialCard;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await updateCard(client, currentCard.id, {
        expectedVersion: currentCard.version,
        patch: buildPatch(currentCard),
      });
    } catch (error) {
      if (!(error instanceof CardVersionConflictError) || attempt === 1) throw error;
      const refreshed = await getCardConsistent(client, currentCard.id);
      if (!refreshed) throw new CardNotFoundError(currentCard.id);
      currentCard = refreshed;
    }
  }
  throw new Error('Unreachable additive Card mutation state');
}

/**
 * List all cards by scanning for items where PK begins with "CARD#",
 * following scan pages so tables beyond one megabyte are fully read.
 */
async function listAllCards(client: DynamoDBDocumentClient): Promise<Card[]> {
  const cards: Card[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const result = await client.send(
      new ScanCommand({
        TableName: TABLE_CARDS,
        FilterExpression: 'begins_with(PK, :prefix)',
        ExpressionAttributeValues: { ':prefix': 'CARD#' },
        ExclusiveStartKey: exclusiveStartKey,
      })
    );
    for (const item of result.Items || []) {
      cards.push(cleanItem(item as Record<string, unknown>) as Card);
    }
    exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return cards;
}

/**
 * A short Card id is a unique prefix (8 or more characters) of a full UUID id,
 * the same rule the CLI applies to Task and CRM ids. Full ids and anything
 * that is not hex-shaped never trigger a scan.
 */
const SHORT_CARD_ID = /^[0-9a-f]{8}[0-9a-f-]{0,27}$/i;
const FULL_CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isShortCardId(id: string): boolean {
  return SHORT_CARD_ID.test(id) && !FULL_CARD_ID.test(id);
}

type CardIdResolution =
  | { kind: 'exact'; id: string }
  | { kind: 'resolved'; id: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matches: string[] };

/**
 * Resolve a Card id that may be a unique short prefix. An existing exact id
 * always wins; an id that is not short-shaped passes through untouched.
 */
async function resolveCardIdPrefix(client: DynamoDBDocumentClient, id: string): Promise<CardIdResolution> {
  if (!isShortCardId(id)) return { kind: 'exact', id };
  if (await getCard(client, id)) return { kind: 'exact', id };
  const needle = id.toLowerCase();
  const matches = new Set<string>();
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const result = await client.send(
      new ScanCommand({
        TableName: TABLE_CARDS,
        ProjectionExpression: 'PK, SK',
        FilterExpression: 'begins_with(PK, :prefix)',
        ExpressionAttributeValues: { ':prefix': `CARD#${needle}` },
        ExclusiveStartKey: exclusiveStartKey,
      })
    );
    for (const item of result.Items || []) {
      const pk = String(item.PK);
      if (item.SK === pk) matches.add(pk.slice('CARD#'.length));
    }
    exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  const found = [...matches].sort();
  if (found.length === 1) return { kind: 'resolved', id: found[0] };
  if (found.length === 0) return { kind: 'none' };
  return { kind: 'ambiguous', matches: found };
}

interface CardPageInput {
  limit?: unknown;
  cursor?: unknown;
}

/** Check only the Cards referenced by open Tasks. */
async function listArchivedCardIds(client: DynamoDBDocumentClient, ids: string[]): Promise<Set<string>> {
  const cards = await readBatch(client, TABLE_CARDS, [...new Set(ids)].map(cardKey), {
    ProjectionExpression: 'id, #status',
    ExpressionAttributeNames: { '#status': 'status' },
  });
  return new Set(cards.filter((card) => card.status === 'archived').map((card) => String(card.id)));
}

/** Read the canonical Cards needed to project linked Tasks. Missing Cards are omitted. */
async function getCardsById(client: DynamoDBDocumentClient, ids: string[]): Promise<Card[]> {
  if (ids.length === 1) {
    const card = await getCard(client, ids[0]);
    return card ? [card] : [];
  }
  const cards = await readBatch(client, TABLE_CARDS, [...new Set(ids)].map(cardKey));
  return cards.map((card) => cleanItem(card)!);
}

/**
 * Read one client-facing Card page. The owner predicate stays in memory so a
 * physical page containing only other owners cannot end the filtered traversal.
 */
function listCardsPage(
  client: DynamoDBDocumentClient,
  input: {
    binding: Parameters<typeof readCollectionPage<Card>>[0]['binding'];
    pagination: CardPageInput;
    matches?: (card: Card) => boolean;
    physicalPageSize?: number;
  },
) {
  return readCollectionPage<Card>({
    client,
    tableName: TABLE_CARDS,
    kind: 'scan',
    command: {
      FilterExpression: 'begins_with(PK, :prefix)',
      ExpressionAttributeValues: { ':prefix': 'CARD#' },
    },
    ...input,
    input: input.pagination,
    keyFor: (card) => ({ PK: `CARD#${card.id}`, SK: `CARD#${card.id}` }),
    cleanItem: (item) => {
      const card = cleanItem(item);
      if (!card) throw new Error('Canonical Card was absent');
      return card;
    },
  });
}

export {
  createCard,
  buildCard,
  getCard,
  getCardConsistent,
  getCardsById,
  updateCard,
  updateCardAdditive,
  parkCard,
  resumeCard,
  archiveCard,
  unarchiveCard,
  listCardsPage,
  listArchivedCardIds,
  listAllCards,
  resolveCardIdPrefix,
  isShortCardId,
  CardVersionConflictError,
  CardNotFoundError,
  CardStatusTransitionError,
  CardTemplateRequiredError,
  isActiveCardStage,
  cardKey,
};
export type { ActiveCardStage, AdditiveCardPatch, CardIdResolution, CardMutation, CardPatch };
