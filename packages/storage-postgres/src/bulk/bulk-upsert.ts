/**
 * Atomic bulk upsert of objects and links, in set-based statements.
 *
 * One transaction (the caller's) holds the whole batch. Per object type, one
 * statement inserts or updates every row (`jsonb_to_recordset` input,
 * `INSERT ... ON CONFLICT DO UPDATE ... WHERE <changed>`) and writes history
 * for the rows it changed. Per link type: the endpoints are locked and checked,
 * the caller keys are checked against existing links, then one upsert runs.
 * The INSERT ... SELECT orders its rows by key, so every batch takes row locks
 * in the same order. Property values travel only as JSON parameters;
 * identifiers come from the declared schema alone.
 *
 * Time bounds, set for this transaction only: a statement timeout, a lock
 * timeout, and a transaction timeout. A timeout is refused as a retryable
 * BATCH_TIMEOUT, and nothing is written.
 *
 * The rules and codes are those of the memory provider (see its bulk upsert
 * tests); the conformance suite holds both to them. Messages name the type and
 * the operation index, never a key or a value.
 */

import { createHash } from 'node:crypto';
import type { PoolClient, QueryResult } from 'pg';
import type {
  BulkCreatedLink,
  BulkMutationResult,
  BulkUpsertCounts,
  BulkUpsertOperation,
  LinkTypeDefinition,
  ObjectTypeDefinition,
  OntologySchema,
  RequestContext,
} from '@openfoundry/spi';
import { OpenFoundryError, assertUpsertOperationShape, bulkOperationError } from '@openfoundry/spi';
import { pgIdent, pgType, snakeCase } from '../schema/type-mapping.js';
import { tableName, historyTableName } from '../objects/object-crud.js';

/** Quote a name that comes from the declared schema as an identifier. */
function quoteName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Key of a link upserted without a caller id; the memory provider computes the same. */
function deriveLinkKey(linkType: string, fromId: string, toId: string): string {
  return `lk:${createHash('sha256').update(`${linkType}\u0000${fromId}\u0000${toId}`).digest('hex').slice(0, 32)}`;
}

const SYSTEM_COLUMNS = ['"_tenant_id"', '"_id"', '"_type"', '"_version"', '"_created_at"', '"_updated_at"', '"_deleted_at"'];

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

/**
 * Atomic upsert of one batch. Validates everything first (no SQL runs for a
 * malformed batch), then writes object groups by type and link groups by type,
 * all in `q`'s transaction. Throws the batch's error, and the caller rolls back.
 */
export async function bulkUpsert(
  q: PoolClient,
  ctx: RequestContext,
  schema: OntologySchema,
  ops: BulkUpsertOperation[],
  dataSchema: string,
  compareProperty?: string,
): Promise<BulkMutationResult> {
  // Validation: the same rules, codes and indexes as the memory provider.
  const seen = new Set<string>();
  const objectGroups = new Map<string, Array<{ index: number; id: string; properties: Record<string, unknown> }>>();
  const linkGroups = new Map<string, Array<{ index: number; key: string; fromId: string; toId: string; properties: Record<string, unknown> }>>();
  const objectNames = new Map<string, string[]>();
  const linkNames = new Map<string, string[]>();
  ops.forEach((op, index) => {
    assertUpsertOperationShape(op, index);
    if (op.type === 'upsertObject') {
      const def = schema.objectTypes.find((t) => t.name === op.objectType);
      if (!def) {
        throw bulkOperationError(index, 'TYPE_NOT_FOUND', 'not_found', `Object type ${op.objectType} is not declared in the schema`);
      }
      const names = def.properties.map((p) => p.name);
      if (compareProperty !== undefined && !names.includes(compareProperty)) {
        throw bulkOperationError(index, 'VALIDATION_ERROR', 'validation', `compareProperty is not a declared property of ${op.objectType}`);
      }
      for (const name of Object.keys(op.properties)) {
        if (!names.includes(name)) {
          throw bulkOperationError(index, 'UNKNOWN_PROPERTY', 'validation', `Object type ${op.objectType} has no property ${name}`);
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
        throw bulkOperationError(index, 'VALIDATION_ERROR', 'validation', `Operation ${index} repeats a key already in this batch`);
      }
      seen.add(key);
      objectNames.set(op.objectType, names);
      const group = objectGroups.get(op.objectType) ?? [];
      group.push({ index, id: op.id, properties: op.properties });
      objectGroups.set(op.objectType, group);
    } else {
      const def = schema.linkTypes.find((t) => t.name === op.linkType);
      if (!def) {
        throw bulkOperationError(index, 'TYPE_NOT_FOUND', 'not_found', `Link type ${op.linkType} is not declared in the schema`);
      }
      const names = (def.properties ?? []).map((p) => p.name);
      for (const name of Object.keys(op.properties ?? {})) {
        if (!names.includes(name)) {
          throw bulkOperationError(index, 'UNKNOWN_PROPERTY', 'validation', `Link type ${op.linkType} has no property ${name}`);
        }
      }
      const key = op.id ?? deriveLinkKey(op.linkType, op.fromId, op.toId);
      const seenKey = `l|${op.linkType}:${key}`;
      if (seen.has(seenKey)) {
        throw bulkOperationError(index, 'VALIDATION_ERROR', 'validation', `Operation ${index} repeats a key already in this batch`);
      }
      seen.add(seenKey);
      linkNames.set(op.linkType, names);
      const group = linkGroups.get(op.linkType) ?? [];
      group.push({ index, key, fromId: op.fromId, toId: op.toId, properties: op.properties ?? {} });
      linkGroups.set(op.linkType, group);
    }
  });

  // Time bounds for this batch only (see the file comment).
  await q.query(BATCH_TIME_BOUNDS);
  const now = new Date().toISOString();
  const objectCounts: BulkUpsertCounts = { created: 0, updated: 0, unchanged: 0 };
  const linkCounts: BulkUpsertCounts = { created: 0, updated: 0, unchanged: 0 };
  const createdByIndex = new Map<number, BulkCreatedLink>();
  const createdLinks: BulkCreatedLink[] = [];

  // Objects first, by type. The SQL orders each group's rows by key, so locks are taken in key order.
  for (const type of [...objectGroups.keys()].sort()) {
    const group = objectGroups.get(type)!;
    const counts = await upsertObjectGroup(q, ctx, type, group, objectNames.get(type)!, schema, dataSchema, compareProperty, now);
    objectCounts.created += counts.created;
    objectCounts.updated += counts.updated;
    objectCounts.unchanged += group.length - counts.created - counts.updated;
  }

  // Links, by type. Each: endpoints locked and checked, caller keys checked, upsert.
  for (const linkType of [...linkGroups.keys()].sort()) {
    const group = linkGroups.get(linkType)!;
    const def = schema.linkTypes.find((t) => t.name === linkType)!;
    const names = linkNames.get(linkType)!;
    const fromTable = tableName(def.fromType, dataSchema);
    const toTable = tableName(def.toType, dataSchema);
    const linkTable = tableName(linkType, dataSchema);

    // 1. Endpoints exist, live in this tenant, and are locked until commit.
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

    // 2. A caller key already used by a link with other endpoints is refused. A
    // link found soft-deleted is being revived: its key is noted, for the tuples.
    const byKey = new Map(group.map((l) => [l.key, l]));
    const existing = await run(
      q,
      `SELECT "_id", "_from_id", "_to_id", "_deleted_at" FROM ${linkTable} WHERE "_tenant_id" = $1 AND "_id" = ANY($2::text[])`,
      [ctx.tenantId, [...byKey.keys()]],
      'link',
    );
    const revivedKeys = new Set<string>();
    for (const row of existing.rows as Array<{ _id: string; _from_id: string; _to_id: string; _deleted_at: unknown }>) {
      const op = byKey.get(row._id)!;
      if (row._from_id !== op.fromId || row._to_id !== op.toId) {
        throw bulkOperationError(op.index, 'LINK_KEY_CONFLICT', 'conflict', `Operation ${op.index}: ${linkType} key already joins other objects`);
      }
      if (row._deleted_at !== null && row._deleted_at !== undefined) revivedKeys.add(row._id);
    }

    // 3. Upsert, rows in key order.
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
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((l) => {
        const rec: Record<string, unknown> = { _id: l.key, _from_id: l.fromId, _to_id: l.toId };
        for (const p of props) {
          // A declared link `id` is the key; the batch cannot set it (shape rule).
          rec[p.name] = p.name === 'id' ? l.key : (Object.hasOwn(l.properties, p.name) && l.properties[p.name] !== undefined ? l.properties[p.name] : null);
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

    // 4. Race guard: a link with this key and other endpoints committed after step 2.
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
    upsert: { objects: objectCounts, links: linkCounts, createdLinks },
  };
}
