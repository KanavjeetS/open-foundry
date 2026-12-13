/**
 * Atomic bulk batch of upserts, soft deletes and re-targets of objects and
 * links, in set-based statements.
 *
 * One transaction (the caller's) holds the whole batch. Per object type, one
 * statement inserts or updates every row (`jsonb_to_recordset` input,
 * `INSERT ... ON CONFLICT DO UPDATE ... WHERE <changed>`) and writes history
 * for the rows it changed. Deletes lock their live rows in key order, then
 * soft-delete them; an object delete cascades to its live links. Per link type:
 * a re-target soft-deletes the other live links from its `fromId`; the
 * endpoints are locked and checked, the caller keys are checked against
 * existing links, then one upsert runs. Property values travel only as JSON
 * parameters; identifiers come from the declared schema alone.
 *
 * Time bounds, set for this transaction only: a statement timeout, a lock
 * timeout, and a transaction timeout. A timeout is refused as a retryable
 * BATCH_TIMEOUT, and nothing is written.
 *
 * The rules and codes are those of the memory provider (see its bulk upsert
 * tests); the conformance suite holds both to them. Messages name the type and
 * the operation index, never a key or a value.
 */

import type { PoolClient, QueryResult } from 'pg';
import type {
  BulkCreatedLink,
  BulkMutationResult,
  BulkOperation,
  BulkUpsertCounts,
  LinkTypeDefinition,
  ObjectTypeDefinition,
  OntologySchema,
  RequestContext,
} from '@openfoundry/spi';
import {
  BULK_MAX_CASCADED_LINKS,
  OpenFoundryError,
  assertDeleteOperationShape,
  assertUpsertOperationShape,
  bulkOperationError,
  cascadeLimitError,
  deriveLinkKey,
  isUpsertOperation,
} from '@openfoundry/spi';
import { pgIdent, pgType, snakeCase } from '../schema/type-mapping.js';
import { tableName, historyTableName } from '../objects/object-crud.js';

/** Quote a name that comes from the declared schema as an identifier. */
function quoteName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const SYSTEM_COLUMNS = [
  '"_tenant_id"',
  '"_id"',
  '"_type"',
  '"_version"',
  '"_created_at"',
  '"_updated_at"',
  '"_deleted_at"',
];

/** Time bounds of one batch: statement, lock, and whole transaction. */
// set_config(name, value, true) is SET LOCAL; one statement sets all three.
const BATCH_TIME_BOUNDS = `SELECT set_config('statement_timeout', '30s', true), set_config('lock_timeout', '5s', true), set_config('transaction_timeout', '60s', true)`;

/** SQLSTATEs of a lock wait, a statement timeout and a transaction timeout. */
const TIMEOUT_CODES: ReadonlySet<string> = new Set(['55P03', '57014', '25P05']);

/** A batch that ran out of time: retryable, and nothing was written. Carries no database text. */
export function batchTimeout(): OpenFoundryError {
  return new OpenFoundryError({
    code: 'BATCH_TIMEOUT',
    category: 'timeout',
    message: 'The batch did not finish in time and nothing was written. Retry the batch.',
    retryable: true,
    details: { operationIndex: -1, code: 'BATCH_TIMEOUT' },
  });
}

/** SQLSTATEs of a deadlock and of a serialization failure: rerunnable, but a batch that keeps losing is out of time. */
const CONTENTION_CODES: ReadonlySet<string> = new Set(['40P01', '40001']);

/**
 * Applied to a whole batch once its transaction's reruns are used up (see
 * withTransaction). A contention failure that is still there is a batch that
 * could not finish: BATCH_TIMEOUT, retryable. Other errors pass through unchanged.
 */
export function mapBatchContention(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CONTENTION_CODES.has(code) ? batchTimeout() : err;
}

/**
 * A Postgres error, mapped to the batch's code. The database message is never
 * kept: it can echo a value or a key. Errors that are not Postgres errors pass through.
 */
export function mapStatementError(err: unknown, kind: 'object' | 'link'): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return err;
  if (TIMEOUT_CODES.has(code)) return batchTimeout();
  if (code === '23502') {
    return bulkOperationError(-1, 'VALIDATION_ERROR', 'validation', 'A required property has no value');
  }
  if (code.startsWith('22')) {
    return bulkOperationError(-1, 'VALIDATION_ERROR', 'validation', 'A value does not match its property type');
  }
  if (code === '23505') {
    return kind === 'link'
      ? bulkOperationError(-1, 'CARDINALITY_VIOLATION', 'conflict', 'A link would break a cardinality constraint')
      : bulkOperationError(-1, 'VALIDATION_ERROR', 'validation', 'A unique property value is already in use');
  }
  return err;
}

async function run(q: PoolClient, sql: string, params: unknown[], kind: 'object' | 'link'): Promise<QueryResult> {
  try {
    return await q.query(sql, params);
  } catch (err) {
    throw mapStatementError(err, kind);
  }
}

interface PropColumn {
  name: string;
  col: string;
  pgType: string;
}

/**
 * The columns of the named properties. Two properties never share a column:
 * Postgres refuses a table with two columns of one name, so applySchema fails
 * for such a schema and no batch runs against it.
 */
function propColumns(names: string[], schema: OntologySchema, kind: 'object' | 'link', type: string): PropColumn[] {
  const list: Array<{ name: string; type: string }> =
    kind === 'object'
      ? (schema.objectTypes.find((t: ObjectTypeDefinition) => t.name === type)?.properties ?? [])
      : (schema.linkTypes.find((t: LinkTypeDefinition) => t.name === type)?.properties ?? []);
  return names.map((name) => {
    const prop = list.find((p) => p.name === name)!;
    return { name, col: pgIdent(snakeCase(name)), pgType: pgType(prop.type) };
  });
}

/** Counts of one object type's group. */
async function upsertObjectGroup(
  q: PoolClient,
  ctx: RequestContext,
  type: string,
  rows: Array<{ id: string; properties: Record<string, unknown> }>,
  names: string[],
  schema: OntologySchema,
  dataSchema: string,
  compareProperty: string | undefined,
  now: string,
): Promise<{ created: number; updated: number }> {
  const props = propColumns(names, schema, 'object', type);
  const table = tableName(type, dataSchema);
  const history = historyTableName(type, dataSchema);

  const recordCols = ['"_id" text', ...props.map((p) => `${quoteName(p.name)} ${p.pgType}`)].join(', ');
  const insertCols = [...SYSTEM_COLUMNS.slice(0, 6), ...props.map((p) => p.col)];
  const allCols = [...SYSTEM_COLUMNS, ...props.map((p) => p.col)];
  const selectValues = [
    '$2::text',
    'x."_id"',
    '$3::text',
    '1',
    '$4::timestamptz',
    '$4::timestamptz',
    ...props.map((p) => `x.${quoteName(p.name)}`),
  ];
  const compare = props.find((p) => p.name === compareProperty);
  let changed: string;
  if (compare) {
    changed = `t.${compare.col} IS DISTINCT FROM EXCLUDED.${compare.col}`;
  } else if (props.length > 0) {
    changed = `ROW(${props.map((p) => `t.${p.col}`).join(', ')}) IS DISTINCT FROM ROW(${props.map((p) => `EXCLUDED.${p.col}`).join(', ')})`;
  } else {
    changed = 'FALSE';
  }
  const setList = [
    ...props.map((p) => `${p.col} = EXCLUDED.${p.col}`),
    `"_version" = t."_version" + 1`,
    `"_updated_at" = EXCLUDED."_updated_at"`,
    `"_deleted_at" = NULL`,
  ];

  const sql = `
    WITH x AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(${recordCols})),
    up AS (
      INSERT INTO ${table} AS t (${insertCols.join(', ')})
      SELECT ${selectValues.join(', ')} FROM x ORDER BY x."_id"
      ON CONFLICT ("_tenant_id", "_id") DO UPDATE
        SET ${setList.join(', ')}
        WHERE ${changed} OR t."_deleted_at" IS NOT NULL
      RETURNING t.*
    ),
    h AS (
      INSERT INTO ${history} (${allCols.join(', ')})
      SELECT ${allCols.join(', ')} FROM up
    )
    SELECT count(*) FILTER (WHERE "_version" = 1)::int AS created,
           count(*) FILTER (WHERE "_version" > 1)::int AS updated
      FROM up`;

  const records = rows.map((r) => {
    const rec: Record<string, unknown> = { _id: r.id };
    for (const p of props) {
      rec[p.name] = Object.hasOwn(r.properties, p.name) && r.properties[p.name] !== undefined ? r.properties[p.name] : null;
    }
    return rec;
  });
  const result = await run(q, sql, [JSON.stringify(records), ctx.tenantId, type, now], 'object');
  const row = result.rows[0] as { created: number; updated: number };
  return { created: row.created, updated: row.updated };
}

/** A link upsert of the batch, as the upsert phase needs it. */
interface LinkUpsertItem {
  index: number;
  key: string;
  fromId: string;
  toId: string;
  properties: Record<string, unknown>;
  replace: boolean;
}

interface LinkRow {
  _id: string;
  _from_id: string;
  _to_id: string;
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorts links as the memory provider does: by link type, then key (code-unit order). */
function sortLinks(rows: BulkCreatedLink[]): BulkCreatedLink[] {
  return rows.sort((a, b) =>
    byText(`${a.linkType}\u0000${a.linkId}`, `${b.linkType}\u0000${b.linkId}`),
  );
}

function linkOf(linkType: string, row: LinkRow): BulkCreatedLink {
  return { linkType, linkId: row._id, fromId: row._from_id, toId: row._to_id };
}

/**
 * Soft-delete the given live rows of a link type, locked in key order first.
 * Returns the rows that were live (and so were deleted); the rest are unchanged.
 */
async function softDeleteLinks(
  q: PoolClient,
  ctx: RequestContext,
  linkTable: string,
  whereSql: string,
  params: unknown[],
  now: string,
): Promise<LinkRow[]> {
  const live = await run(
    q,
    `SELECT "_id", "_from_id", "_to_id" FROM ${linkTable}
      WHERE "_tenant_id" = $1 AND "_deleted_at" IS NULL AND ${whereSql}
      ORDER BY "_id" FOR UPDATE`,
    [ctx.tenantId, ...params],
    'link',
  );
  const rows = live.rows as LinkRow[];
  if (rows.length > 0) {
    await run(
      q,
      `UPDATE ${linkTable} SET "_deleted_at" = $3::timestamptz, "_version" = "_version" + 1, "_updated_at" = $3::timestamptz
        WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[])`,
      [ctx.tenantId, rows.map((r) => r._id), now],
      'link',
    );
  }
  return rows;
}

/**
 * Atomic batch of upserts, soft deletes, link deletes and re-targets. Validates
 * everything first (no SQL runs for a malformed batch), then writes in the fixed
 * order of spec 4b.3, all in `q`'s transaction: object upserts; explicit link
 * deletes; object deletes, each with its link cascade; link upserts, each after
 * its re-target. Throws the batch's error, and the caller rolls back.
 */
export async function bulkUpsert(
  q: PoolClient,
  ctx: RequestContext,
  schema: OntologySchema,
  ops: BulkOperation[],
  dataSchema: string,
  compareProperty?: string,
): Promise<BulkMutationResult> {
  // 1. Validation: the same rules, codes and indexes as the memory provider.
  const seen = new Set<string>();
  const retarget = new Map<string, boolean>(); // `${linkType}|${fromId}` -> a re-target seen
  const objectGroups = new Map<
    string,
    Array<{ index: number; id: string; properties: Record<string, unknown> }>
  >();
  const linkGroups = new Map<string, LinkUpsertItem[]>();
  const linkDeleteGroups = new Map<string, Array<{ index: number; key: string }>>();
  const objectDeleteGroups = new Map<string, Array<{ index: number; id: string }>>();
  const objectNames = new Map<string, string[]>();
  const linkNames = new Map<string, string[]>();
  const hasDeletes = ops.some((op) => op.type === 'deleteObject' || op.type === 'deleteLink');
  ops.forEach((op, index) => {
    if (isUpsertOperation(op)) {
      assertUpsertOperationShape(op, index);
      if (op.type === 'upsertObject') {
        const def = schema.objectTypes.find((t) => t.name === op.objectType);
        if (!def) {
          throw bulkOperationError(
            index,
            'TYPE_NOT_FOUND',
            'not_found',
            `Object type ${op.objectType} is not declared in the schema`,
          );
        }
        const names = def.properties.map((p) => p.name);
        if (compareProperty !== undefined && !names.includes(compareProperty)) {
          throw bulkOperationError(
            index,
            'VALIDATION_ERROR',
            'validation',
            `compareProperty is not a declared property of ${op.objectType}`,
          );
        }
        for (const name of Object.keys(op.properties)) {
          if (!names.includes(name)) {
            throw bulkOperationError(
              index,
              'UNKNOWN_PROPERTY',
              'validation',
              `Object type ${op.objectType} has no property ${name}`,
            );
          }
        }
        // A required property is always sent; with compareProperty, every object carries it.
        const absent = (name: string): boolean =>
          op.properties[name] === undefined || op.properties[name] === null;
        for (const p of def.properties) {
          if (p.required && absent(p.name)) {
            throw bulkOperationError(
              index,
              'VALIDATION_ERROR',
              'validation',
              `Object type ${op.objectType} requires property ${p.name}`,
            );
          }
        }
        if (compareProperty !== undefined && absent(compareProperty)) {
          throw bulkOperationError(
            index,
            'VALIDATION_ERROR',
            'validation',
            `Every object in an upsert batch must carry ${compareProperty}`,
          );
        }
        const key = `o|${op.objectType}:${op.id}`;
        if (seen.has(key)) {
          throw bulkOperationError(
            index,
            'VALIDATION_ERROR',
            'validation',
            `Operation ${index} repeats a key already in this batch`,
          );
        }
        seen.add(key);
        objectNames.set(op.objectType, names);
        const group = objectGroups.get(op.objectType) ?? [];
        group.push({ index, id: op.id, properties: op.properties });
        objectGroups.set(op.objectType, group);
      } else {
        const def = schema.linkTypes.find((t) => t.name === op.linkType);
        if (!def) {
          throw bulkOperationError(
            index,
            'TYPE_NOT_FOUND',
            'not_found',
            `Link type ${op.linkType} is not declared in the schema`,
          );
        }
        const replace = op.replaceExisting === true;
        if (replace && def.cardinality !== 'MANY_TO_ONE') {
          throw bulkOperationError(
            index,
            'VALIDATION_ERROR',
            'validation',
            'replaceExisting applies only to a MANY_TO_ONE link type',
          );
        }
        const names = (def.properties ?? []).map((p) => p.name);
        for (const name of Object.keys(op.properties ?? {})) {
          if (!names.includes(name)) {
            throw bulkOperationError(
              index,
              'UNKNOWN_PROPERTY',
              'validation',
              `Link type ${op.linkType} has no property ${name}`,
            );
          }
        }
        const key = op.id ?? deriveLinkKey(op.linkType, op.fromId, op.toId);
        const seenKey = `l|${op.linkType}:${key}`;
        if (seen.has(seenKey)) {
          throw bulkOperationError(
            index,
            'VALIDATION_ERROR',
            'validation',
            `Operation ${index} repeats a key already in this batch`,
          );
        }
        seen.add(seenKey);
        const group0 = `${op.linkType}|${op.fromId}`;
        if (retarget.has(group0) && (replace || retarget.get(group0) === true)) {
          throw bulkOperationError(
            index,
            'VALIDATION_ERROR',
            'validation',
            `Operation ${index}: two operations of ${op.linkType} from one object, one of them a re-target`,
          );
        }
        retarget.set(group0, retarget.get(group0) === true || replace);
        linkNames.set(op.linkType, names);
        const group = linkGroups.get(op.linkType) ?? [];
        group.push({
          index,
          key,
          fromId: op.fromId,
          toId: op.toId,
          properties: op.properties ?? {},
          replace,
        });
        linkGroups.set(op.linkType, group);
      }
    } else if (op.type === 'deleteObject') {
      if (op.mode === 'hard') {
        throw bulkOperationError(
          index,
          'VALIDATION_ERROR',
          'validation',
          'A hard delete is not part of an atomic batch',
        );
      }
      assertDeleteOperationShape(op, index);
      if (!schema.objectTypes.some((t) => t.name === op.objectType)) {
        throw bulkOperationError(
          index,
          'TYPE_NOT_FOUND',
          'not_found',
          `Object type ${op.objectType} is not declared in the schema`,
        );
      }
      const key = `o|${op.objectType}:${op.id}`;
      if (seen.has(key)) {
        throw bulkOperationError(index, 'VALIDATION_ERROR', 'validation', `Operation ${index} repeats a key already in this batch`);
      }
      seen.add(key);
      const group = objectDeleteGroups.get(op.objectType) ?? [];
      group.push({ index, id: op.id });
      objectDeleteGroups.set(op.objectType, group);
    } else if (op.type === 'deleteLink') {
      assertDeleteOperationShape(op, index);
      if (!schema.linkTypes.some((t) => t.name === op.linkType)) {
        throw bulkOperationError(
          index,
          'TYPE_NOT_FOUND',
          'not_found',
          `Link type ${op.linkType} is not declared in the schema`,
        );
      }
      const seenKey = `l|${op.linkType}:${op.id}`;
      if (seen.has(seenKey)) {
        throw bulkOperationError(index, 'VALIDATION_ERROR', 'validation', `Operation ${index} repeats a key already in this batch`);
      }
      seen.add(seenKey);
      const group = linkDeleteGroups.get(op.linkType) ?? [];
      group.push({ index, key: op.id });
      linkDeleteGroups.set(op.linkType, group);
    } else {
      throw bulkOperationError(
        index,
        'VALIDATION_ERROR',
        'validation',
        'An atomic batch may hold only upsert, deleteLink and soft deleteObject operations',
      );
    }
  });

  // Time bounds for this batch only (see the file comment).
  await q.query(BATCH_TIME_BOUNDS);
  const now = new Date().toISOString();
  const objectCounts: BulkUpsertCounts = { created: 0, updated: 0, unchanged: 0 };
  const linkCounts: BulkUpsertCounts = { created: 0, updated: 0, unchanged: 0 };
  if (hasDeletes) {
    objectCounts.deleted = 0;
    linkCounts.deleted = 0;
  }
  const createdByIndex = new Map<number, BulkCreatedLink>();
  const createdLinks: BulkCreatedLink[] = [];
  const deletedLinks: BulkCreatedLink[] = [];
  let linksReplaced = 0;
  let linksCascaded = 0;

  // 2. Object upserts, by type. The SQL orders each group's rows by key, so locks are taken in key order.
  for (const type of [...objectGroups.keys()].sort()) {
    const group = objectGroups.get(type)!;
    const counts = await upsertObjectGroup(q, ctx, type, group, objectNames.get(type)!, schema, dataSchema, compareProperty, now);
    objectCounts.created += counts.created;
    objectCounts.updated += counts.updated;
    objectCounts.unchanged += group.length - counts.created - counts.updated;
  }

  // 3. Explicit link deletes, by link type then key. A link already deleted, or absent, is unchanged.
  const explicitDeleted: BulkCreatedLink[] = [];
  for (const linkType of [...linkDeleteGroups.keys()].sort()) {
    const group = linkDeleteGroups.get(linkType)!;
    const rows = await softDeleteLinks(
      q,
      ctx,
      tableName(linkType, dataSchema),
      `"_id" = ANY($2::text[])`,
      [group.map((g) => g.key)],
      now,
    );
    linkCounts.deleted = (linkCounts.deleted ?? 0) + rows.length;
    linkCounts.unchanged += group.length - rows.length;
    for (const r of rows) explicitDeleted.push(linkOf(linkType, r));
  }
  deletedLinks.push(...sortLinks(explicitDeleted));

  // 4. Object deletes, by type. Each deleted object's live links are cascaded: the
  // links of every declared link type with it as an endpoint. The cascade is
  // gathered and counted over the whole batch before any of it is written, so
  // a batch over the cap is refused with nothing written.
  const deletedByType = new Map<string, string[]>();
  for (const type of [...objectDeleteGroups.keys()].sort()) {
    const group = objectDeleteGroups.get(type)!;
    const table = tableName(type, dataSchema);
    const history = historyTableName(type, dataSchema);
    const props = propColumns(
      (schema.objectTypes.find((t) => t.name === type)?.properties ?? []).map((p) => p.name),
      schema,
      'object',
      type,
    );
    const allCols = [...SYSTEM_COLUMNS, ...props.map((p) => p.col)];
    const ids = group.map((g) => g.id);
    const live = await run(
      q,
      `SELECT "_id" FROM ${table} WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[]) AND "_deleted_at" IS NULL ORDER BY "_id" FOR UPDATE`,
      [ctx.tenantId, ids],
      'object',
    );
    const liveIds = (live.rows as Array<{ _id: string }>).map((r) => r._id);
    objectCounts.deleted = (objectCounts.deleted ?? 0) + liveIds.length;
    objectCounts.unchanged += group.length - liveIds.length;
    if (liveIds.length === 0) continue;
    deletedByType.set(type, liveIds);
    await run(
      q,
      `WITH up AS (
         UPDATE ${table} AS t
            SET "_deleted_at" = $3::timestamptz, "_version" = t."_version" + 1, "_updated_at" = $3::timestamptz
          WHERE t."_tenant_id" = $1 AND t."_id" = ANY($2::text[]) AND t."_deleted_at" IS NULL
         RETURNING t.*
       )
       INSERT INTO ${history} (${allCols.join(', ')}) SELECT ${allCols.join(', ')} FROM up`,
      [ctx.tenantId, liveIds, now],
      'object',
    );
  }

  // 4b. Gather the cascade of every deleted object, over every declared link type it touches.
  const cascadePlan: Array<{ linkType: string; rows: LinkRow[] }> = [];
  for (const linkType of schema.linkTypes.map((t) => t.name).sort()) {
    const def = schema.linkTypes.find((t) => t.name === linkType)!;
    const fromIds = deletedByType.get(def.fromType) ?? [];
    const toIds = deletedByType.get(def.toType) ?? [];
    if (fromIds.length === 0 && toIds.length === 0) continue;
    const found = await run(
      q,
      `SELECT "_id", "_from_id", "_to_id" FROM ${tableName(linkType, dataSchema)}
        WHERE "_tenant_id" = $1 AND "_deleted_at" IS NULL
          AND ("_from_id" = ANY($2::text[]) OR "_to_id" = ANY($3::text[]))
        ORDER BY "_id" FOR UPDATE`,
      [ctx.tenantId, fromIds, toIds],
      'link',
    );
    const rows = found.rows as LinkRow[];
    if (rows.length > 0) cascadePlan.push({ linkType, rows });
  }
  const cascadeCount = cascadePlan.reduce((n, p) => n + p.rows.length, 0);
  if (cascadeCount > BULK_MAX_CASCADED_LINKS) throw cascadeLimitError(cascadeCount);
  const cascaded: BulkCreatedLink[] = [];
  for (const plan of cascadePlan) {
    await run(
      q,
      `UPDATE ${tableName(plan.linkType, dataSchema)} SET "_deleted_at" = $3::timestamptz, "_version" = "_version" + 1, "_updated_at" = $3::timestamptz
        WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[])`,
      [ctx.tenantId, plan.rows.map((r) => r._id), now],
      'link',
    );
    for (const r of plan.rows) cascaded.push(linkOf(plan.linkType, r));
  }
  linksCascaded = cascaded.length;
  deletedLinks.push(...sortLinks(cascaded));

  // 5. Link upserts, by type. A re-target first soft-deletes the other live links
  // from its `fromId`; then the endpoints, the caller keys and the upsert, as before.
  for (const linkType of [...linkGroups.keys()].sort()) {
    const group = linkGroups.get(linkType)!;
    const def = schema.linkTypes.find((t) => t.name === linkType)!;
    const names = linkNames.get(linkType)!;
    const fromTable = tableName(def.fromType, dataSchema);
    const toTable = tableName(def.toType, dataSchema);
    const linkTable = tableName(linkType, dataSchema);

    // 5a. Re-target: the live links from each replacing operation's fromId, other than its own key.
    const replacing = group.filter((l) => l.replace);
    if (replacing.length > 0) {
      const keep = new Set(replacing.map((l) => `${l.fromId}\u0000${l.key}`));
      const found = await run(
        q,
        `SELECT "_id", "_from_id", "_to_id" FROM ${linkTable}
          WHERE "_tenant_id" = $1 AND "_deleted_at" IS NULL AND "_from_id" = ANY($2::text[])
          ORDER BY "_id" FOR UPDATE`,
        [ctx.tenantId, [...new Set(replacing.map((l) => l.fromId))]],
        'link',
      );
      const victims = (found.rows as LinkRow[]).filter(
        (r) => !keep.has(`${r._from_id}\u0000${r._id}`),
      );
      if (victims.length > 0) {
        await run(
          q,
          `UPDATE ${linkTable} SET "_deleted_at" = $3::timestamptz, "_version" = "_version" + 1, "_updated_at" = $3::timestamptz
            WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[])`,
          [ctx.tenantId, victims.map((r) => r._id), now],
          'link',
        );
      }
      linksReplaced += victims.length;
      deletedLinks.push(...sortLinks(victims.map((r) => linkOf(linkType, r))));
    }

    // 5b. Endpoints exist, live in this tenant, and are locked until commit.
    const endpointFound = async (table: string, ids: string[]): Promise<Set<string>> => {
      const r = await run(
        q,
        `SELECT "_id" FROM ${table} WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[]) AND "_deleted_at" IS NULL ORDER BY "_id" FOR SHARE`,
        [ctx.tenantId, ids],
        'link',
      );
      return new Set(r.rows.map((x) => (x as { _id: string })._id));
    };
    const fromIds = [...new Set(group.map((l) => l.fromId))].sort();
    const toIds = [...new Set(group.map((l) => l.toId))].sort();
    const fromFound = await endpointFound(fromTable, fromIds);
    const toFound = await endpointFound(toTable, toIds);
    const missing = group.filter((l) => !fromFound.has(l.fromId) || !toFound.has(l.toId)).map((l) => l.index);
    if (missing.length > 0) {
      throw bulkOperationError(missing[0]!, 'LINK_ENDPOINT_NOT_FOUND', 'validation', 'A link endpoint does not exist or is soft-deleted', {
        operationIndexes: missing.slice(0, 20),
      });
    }

    // 5c. A caller key already used by a link with other endpoints is refused. A
    // link found soft-deleted is being revived: its key is noted, for the tuples.
    const byKey = new Map(group.map((l) => [l.key, l]));
    const existing = await run(
      q,
      `SELECT "_id", "_from_id", "_to_id", "_deleted_at" FROM ${linkTable} WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[])`,
      [ctx.tenantId, [...byKey.keys()]],
      'link',
    );
    const revivedKeys = new Set<string>();
    for (const row of existing.rows as Array<{
      _id: string;
      _from_id: string;
      _to_id: string;
      _deleted_at: unknown;
    }>) {
      const op = byKey.get(row._id)!;
      if (row._from_id !== op.fromId || row._to_id !== op.toId) {
        throw bulkOperationError(op.index, 'LINK_KEY_CONFLICT', 'conflict', `Operation ${op.index}: ${linkType} key already joins other objects`);
      }
      if (row._deleted_at !== null && row._deleted_at !== undefined) revivedKeys.add(row._id);
    }

    // 5d. Upsert, rows in key order.
    const props = propColumns(names, schema, 'link', linkType);
    const recordCols = ['"_id" text', '"_from_id" text', '"_to_id" text', ...props.map((p) => `${quoteName(p.name)} ${p.pgType}`)].join(', ');
    const columns = [
      '"_tenant_id"', '"_id"', '"_type"', '"_from_type"', '"_from_id"', '"_to_type"', '"_to_id"',
      '"_version"', '"_created_at"', '"_updated_at"', ...props.map((p) => p.col),
    ];
    const selectValues = [
      '$2::text', 'x."_id"', '$3::text', '$4::text', 'x."_from_id"', '$5::text', 'x."_to_id"',
      '1', '$6::timestamptz', '$6::timestamptz', ...props.map((p) => `x.${quoteName(p.name)}`),
    ];
    const changed = props.length > 0
      ? `ROW(${props.map((p) => `l.${p.col}`).join(', ')}) IS DISTINCT FROM ROW(${props.map((p) => `EXCLUDED.${p.col}`).join(', ')})`
      : 'FALSE';
    const setList = [
      ...props.map((p) => `${p.col} = EXCLUDED.${p.col}`),
      `"_version" = l."_version" + 1`,
      `"_updated_at" = EXCLUDED."_updated_at"`,
      `"_deleted_at" = NULL`,
    ];
    const upsertSql = `
      WITH x AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(${recordCols}))
      INSERT INTO ${linkTable} AS l (${columns.join(', ')})
      SELECT ${selectValues.join(', ')} FROM x ORDER BY x."_id"
      ON CONFLICT ("_tenant_id", "_id") DO UPDATE
        SET ${setList.join(', ')}
        WHERE ${changed} OR l."_deleted_at" IS NOT NULL
      RETURNING l."_id", l."_from_id", l."_to_id", l."_version"`;
    const records = [...group]
      .sort((a, b) => byText(a.key, b.key))
      .map((l) => {
        const rec: Record<string, unknown> = { _id: l.key, _from_id: l.fromId, _to_id: l.toId };
        for (const p of props) {
          // A declared link `id` is the key; the batch cannot set it (shape rule).
          rec[p.name] =
            p.name === 'id'
              ? l.key
              : Object.hasOwn(l.properties, p.name) && l.properties[p.name] !== undefined
                ? l.properties[p.name]
                : null;
        }
        return rec;
      });
    const written = await run(q, upsertSql, [JSON.stringify(records), ctx.tenantId, linkType, def.fromType, def.toType, now], 'link');
    const createdKeys = new Set<string>();
    let updatedHere = 0;
    for (const row of written.rows as Array<{ _id: string; _version: number }>) {
      if (row._version === 1) createdKeys.add(row._id);
      else updatedHere++;
    }
    linkCounts.created += createdKeys.size;
    linkCounts.updated += updatedHere;
    linkCounts.unchanged += group.length - createdKeys.size - updatedHere;

    // 5e. Race guard: a link with this key and other endpoints committed after 5c.
    const clash = await run(
      q,
      `SELECT l."_id" FROM ${linkTable} AS l
         JOIN jsonb_to_recordset($1::jsonb) AS r("_id" text, "_from_id" text, "_to_id" text) ON l."_id" = r."_id"
        WHERE l."_tenant_id" = $2 AND (l."_from_id" <> r."_from_id" OR l."_to_id" <> r."_to_id")
        LIMIT 1`,
      [
        JSON.stringify(group.map((l) => ({ _id: l.key, _from_id: l.fromId, _to_id: l.toId }))),
        ctx.tenantId,
      ],
      'link',
    );
    if (clash.rows.length > 0) {
      const id = (clash.rows[0] as { _id: string })._id;
      throw bulkOperationError(byKey.get(id)!.index, 'LINK_KEY_CONFLICT', 'conflict', `Operation ${byKey.get(id)!.index}: ${linkType} key already joins other objects`);
    }

    // Created and revived links both mint their tuple; a revived link is counted updated.
    for (const l of group) {
      if (createdKeys.has(l.key) || revivedKeys.has(l.key)) {
        createdByIndex.set(l.index, { linkType, linkId: l.key, fromId: l.fromId, toId: l.toId });
      }
    }
  }

  // createdLinks in operation order, as the memory provider reports them.
  for (const index of [...createdByIndex.keys()].sort((a, b) => a - b)) createdLinks.push(createdByIndex.get(index)!);

  return {
    accepted: ops.length,
    failed: 0,
    errors: [],
    upsert: {
      objects: objectCounts,
      links: linkCounts,
      createdLinks,
      linksReplaced,
      linksCascaded,
      deletedLinks,
    },
  };
}
