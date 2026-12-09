/**
 * Shape rules for bulk upsert batches, shared by every provider so they refuse
 * the same malformed requests with the same codes. Rules that need the
 * provider's state (declared types and properties, tenant data, endpoints,
 * cardinality, key conflicts) stay with each provider.
 *
 * Errors name the operation by index and carry it in `details` as
 * `{ operationIndex, code }`. Messages never contain a property value.
 */

import { OpenFoundryError, type ErrorCategory } from './errors.js';
import type { BulkMutationRequest, BulkOperation } from './ontology.js';

export type BulkUpsertOperation = Extract<BulkOperation, { type: 'upsertObject' | 'upsertLink' }>;

export function isUpsertOperation(op: BulkOperation): op is BulkUpsertOperation {
  return op.type === 'upsertObject' || op.type === 'upsertLink';
}

/** A batch-level or per-operation error; `operationIndex` is -1 for the batch. */
export function bulkOperationError(
  operationIndex: number,
  code: string,
  category: ErrorCategory,
  message: string,
  extra: Record<string, unknown> = {},
): OpenFoundryError {
  return new OpenFoundryError({
    code,
    category,
    message,
    details: { ...extra, operationIndex, code },
  });
}

/**
 * Batch-level rules. Returns true when the request is an atomic upsert batch.
 * Upserts need `atomic: true`; an atomic batch holds only upserts; and
 * `compareProperty` applies only to an atomic batch.
 */
export function assertUpsertBatch(request: BulkMutationRequest): boolean {
  const ops = request.operations;
  if (request.atomic === true) {
    const other = ops.findIndex((op) => !isUpsertOperation(op));
    if (other !== -1) {
      throw bulkOperationError(
        other,
        'VALIDATION_ERROR',
        'validation',
        'An atomic batch may hold only upsert operations',
      );
    }
    return true;
  }
  const firstUpsert = ops.findIndex(isUpsertOperation);
  if (firstUpsert !== -1) {
    throw bulkOperationError(
      firstUpsert,
      'VALIDATION_ERROR',
      'validation',
      'Upsert operations require atomic: true',
    );
  }
  if (request.compareProperty !== undefined) {
    throw bulkOperationError(
      -1,
      'VALIDATION_ERROR',
      'validation',
      'compareProperty applies only to an atomic upsert batch',
    );
  }
  return false;
}

function requireId(value: unknown, field: string, index: number): void {
  if (typeof value !== 'string' || value === '') {
    throw bulkOperationError(
      index,
      'VALIDATION_ERROR',
      'validation',
      `Operation ${index}: ${field} must be a non-empty string`,
    );
  }
}

function requireProperties(value: unknown, index: number): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw bulkOperationError(
      index,
      'VALIDATION_ERROR',
      'validation',
      `Operation ${index}: properties must be an object`,
    );
  }
}

/**
 * Shape of one upsert operation: non-empty ids, object-valued properties, and
 * no system property (`_` prefix). A link's `id` property is refused: the key
 * is the link's `id`, given as the operation's `id` or derived.
 */
export function assertUpsertOperationShape(op: BulkUpsertOperation, index: number): void {
  let properties: Record<string, unknown> | undefined;
  if (op.type === 'upsertObject') {
    requireId(op.id, 'id', index);
    requireProperties(op.properties, index);
    properties = op.properties;
  } else {
    requireId(op.fromId, 'fromId', index);
    requireId(op.toId, 'toId', index);
    if (op.id !== undefined) requireId(op.id, 'id', index);
    properties = op.properties;
    if (properties !== undefined) requireProperties(properties, index);
  }
  for (const key of Object.keys(properties ?? {})) {
    if (key.startsWith('_') || (op.type === 'upsertLink' && key === 'id')) {
      throw bulkOperationError(
        index,
        'PROTECTED_FIELD',
        'validation',
        `Operation ${index}: ${key} is a system field and cannot be set`,
      );
    }
  }
}
