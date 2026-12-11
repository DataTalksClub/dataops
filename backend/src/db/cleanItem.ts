/**
 * Strip DynamoDB partition and sort keys (`PK`, `SK`) and derived sparse index
 * keys (`GSI5PK`, `openQueuePK`, `openQueueSK`), returning `null` when absent.
 */
export function cleanItem<T = Record<string, unknown>>(item?: Record<string, unknown>): T | null {
  if (!item) return null;
  const {
    PK: _pk,
    SK: _sk,
    GSI5PK: _type,
    openQueuePK: _openPk,
    openQueueSK: _openSk,
    ...rest
  } = item;
  return rest as unknown as T;
}

/** Strip DynamoDB keys (`PK`, `SK`, `GSI5PK`, `openQueuePK`, `openQueueSK`) from a known item. */
export function cleanRequiredItem<T = Record<string, unknown>>(item: Record<string, unknown>): T {
  const {
    PK: _pk,
    SK: _sk,
    GSI5PK: _type,
    openQueuePK: _openPk,
    openQueueSK: _openSk,
    ...rest
  } = item;
  return rest as unknown as T;
}
