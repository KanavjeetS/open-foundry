/**
 * Bulk upsert route: POST /api/v1/bulk/upsert (ct patch 4, with the stage C review fixes).
 *
 * A connector (the CT bridge) loads a batch of objects and links in one atomic
 * request. Only a caller whose token carries an allowed `azp` (client id), an
 * allowed tenant and the bridge role may call it, and the batch may name only
 * the types the deployment allows. It is not a general write path: it takes
 * only declared, stored properties, and its deletes are soft (there is no hard
 * delete path).
 *
 * Pipeline, in order:
 *   1. a Bearer token is required, even in development (no dev-user fallback)
 *   2. authenticate the token
 *   3. the tenant, client and role gate (a refusal writes at most one denied
 *      audit record per principal per minute)
 *   4. the rate limiter, after the gate: a refused caller is always audited,
 *      and an allowed caller that is limited gets 429 with no audit record
 *   5. the body is parsed here, after auth, so unauthenticated callers cannot
 *      make the server parse a large body
 *   6. validate the body (any issue rejects the whole batch)
 *   7. bulkMutate, atomic, with the batch's keys and the request's traceId
 *   8. relationship tuples for the links this batch created or revived, for
 *      link types the deployment allows to mint tuples
 *   9. one audit record for the batch
 *  10. respond; every error envelope carries the request's traceId
 *
 * Responses and logs never contain a property value, an id, or the text of a
 * non-platform error: only codes, indexes and counts.
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { EnumDefinition, FieldDefinition, ParsedSchema } from '@openfoundry/odl';
import type {
  AuditDetail,
  BulkAuditSummary,
  BulkCreatedLink,
  BulkMutationResult,
  BulkOperation,
  RequestContext,
  StorageProvider,
} from '@openfoundry/spi';
import { deriveLinkKey, isPlatformError } from '@openfoundry/spi';
import type {
  AuditWriter,
  AuthenticatedUser,
  AuthorizationService,
  OidcAuthenticator,
} from '@openfoundry/security';
import type { RateLimiter, RateLimitIdentity } from '../governance/index.js';
import type { AuthenticatedUserInfo } from '../graphql/types.js';
import { logger } from '../logger.js';
import { toClientError } from '../client-error.js';
import { createRestErrorResponse } from './errors.js';
import type { RestResponse } from './types.js';

export const BULK_UPSERT_PATH = '/api/v1/bulk/upsert';

/** The OpenFGA base type for subjects. A tuple whose subject is this type is never minted. */
const FGA_USER_TYPE = 'user';

const HARD_MAX_OPS = 1000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_ROLE = 'bridge';
const MAX_STRING_BYTES = 64 * 1024;
/** Deepest nesting of arrays and objects a JSON property value may have. */
const MAX_JSON_DEPTH = 32;
const MAX_ERRORS_IN_RESPONSE = 20;
const MAX_FIELD_CHARS = 100;
const DENIED_AUDIT_MAX_ENTRIES = 10_000;
const MINUTE_MS = 60_000;

// Batch, object and link ids. ':' and '#' are excluded: object ids become OpenFGA
// object ids, and OpenFGA rejects them ("invalid 'object' field format"). Use '.' as
// the separator, e.g. inv.fixture.000001.
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,199}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SIZE_PATTERN = /^(\d+)\s*(b|kb|mb)?$/i;
/** A UTF-16 code unit that is a surrogate without its partner. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['batchId', 'compareProperty', 'operations']);
type AuditObjectCounts = BulkAuditSummary['objects'];
type AuditLinkCounts = BulkAuditSummary['links'];
type OperationKinds = BulkAuditSummary['operationKinds'];
const ZERO_OBJECT_COUNTS: AuditObjectCounts = { created: 0, updated: 0, unchanged: 0, deleted: 0 };
const ZERO_LINK_COUNTS: AuditLinkCounts = {
  created: 0,
  updated: 0,
  unchanged: 0,
  deleted: 0,
  replaced: 0,
  cascaded: 0,
};
const NO_OPERATIONS: OperationKinds = {
  upsertObject: 0,
  upsertLink: 0,
  deleteObject: 0,
  deleteLink: 0,
  replaceExisting: 0,
};

// ─── Configuration ───

export interface BulkRouteConfig {
  /** Allowed values of the token's `azp` claim. */
  clientIds: string[];
  /** Allowed token tenants. Must not be empty for the route to be mounted. */
  tenants: string[];
  /** Object and link type names the bridge may write. Must not be empty for the route to be mounted. */
  types: string[];
  /** Link types for which created or revived links mint ReBAC tuples. Empty: mint nothing. */
  tupleLinkTypes: string[];
  /** Role the caller must hold. */
  role: string;
  /** Largest number of operations in one batch (never above 1000). */
  maxOps: number;
  /** Largest request body in bytes. */
  maxBytes: number;
}

/**
 * Reads the route configuration. Returns null unless BULK_UPSERT_CLIENT_IDS,
 * BULK_UPSERT_TENANTS and BULK_UPSERT_TYPES are all set and non-empty: the route
 * is then not mounted. Throws on a malformed limit, a wildcard, or tuple link
 * types together with more than one tenant, naming the variable (never its value).
 */
export function parseBulkConfig(env: NodeJS.ProcessEnv): BulkRouteConfig | null {
  const clientIds = readList(env, 'BULK_UPSERT_CLIENT_IDS');
  const tenants = readList(env, 'BULK_UPSERT_TENANTS');
  const types = readList(env, 'BULK_UPSERT_TYPES');
  const tupleLinkTypes = readList(env, 'BULK_UPSERT_TUPLE_LINK_TYPES');
  if (clientIds.length === 0 || tenants.length === 0 || types.length === 0) return null;
  // A relationship tuple carries no tenant, so one tuple would be read by every
  // tenant's checks. Tuples are therefore allowed only while a single tenant is.
  if (tupleLinkTypes.length > 0 && tenants.length > 1) {
    throw new Error(
      'BULK_UPSERT_TUPLE_LINK_TYPES requires exactly one BULK_UPSERT_TENANTS entry: relationship tuples are not tenant-qualified',
    );
  }
  if (tupleLinkTypes.some((name) => !types.includes(name))) {
    throw new Error('BULK_UPSERT_TUPLE_LINK_TYPES must each also be listed in BULK_UPSERT_TYPES');
  }
  const role = env['BULK_UPSERT_ROLE']?.trim() || DEFAULT_ROLE;
  return {
    clientIds,
    tenants,
    types,
    tupleLinkTypes,
    role,
    maxOps: parseMaxOps(env['BULK_UPSERT_MAX_OPS']),
    maxBytes: parseMaxBytes(env['BULK_UPSERT_MAX_BYTES']),
  };
}

/** A comma list: trimmed, empty entries dropped. A wildcard is refused. */
function readList(env: NodeJS.ProcessEnv, name: string): string[] {
  const items = (env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.some((s) => s.includes('*'))) {
    throw new Error(`${name} must not contain a wildcard`);
  }
  return items;
}

function parseMaxOps(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return HARD_MAX_OPS;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
    throw new Error('BULK_UPSERT_MAX_OPS must be a positive integer');
  }
  return Math.min(Number(trimmed), HARD_MAX_OPS);
}

function parseMaxBytes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_BYTES;
  const match = SIZE_PATTERN.exec(raw.trim());
  if (!match) throw new Error('BULK_UPSERT_MAX_BYTES must be a byte size such as 4mb');
  const value = Number(match[1]);
  const unit = (match[2] ?? 'b').toLowerCase();
  const multiplier = unit === 'mb' ? 1024 * 1024 : unit === 'kb' ? 1024 : 1;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('BULK_UPSERT_MAX_BYTES must be a byte size such as 4mb');
  }
  return value * multiplier;
}

// ─── Dependencies ───

type TupleMap = ReadonlyMap<string, { relation: string; fromType: string; toType: string }>;

export interface BulkDeps {
  storage: Pick<StorageProvider, 'bulkMutate'>;
  schema: ParsedSchema;
  auditWriter: Pick<AuditWriter, 'write'>;
  authorizationService: Pick<AuthorizationService, 'writeRelationships'>;
  /** Link types that mint ReBAC tuples, and the relation each mints. Undefined when OpenFGA is not configured. */
  linkTupleMap?: TupleMap;
  rateLimiter: RateLimiter;
}

export interface MountOptions {
  authenticator: Pick<OidcAuthenticator, 'authenticate'>;
  /** Accepted for symmetry with the other routes. Development does not relax authentication here. */
  isDev: boolean;
  cfg: BulkRouteConfig;
}

// ─── Body parsing and path ───

/**
 * True when the request is for the bulk route. Express routes case-insensitively
 * and ignores one trailing slash or more, so this does the same: lower case, no
 * query string, trailing slashes removed. A `//` prefix is not the route.
 */
export function isBulkUpsertPath(req: { url?: string; path?: string }): boolean {
  const path = (req.url ?? req.path ?? '').split('?')[0]!.toLowerCase();
  if (path.startsWith('//')) return false;
  return path.replace(/\/+$/, '') === BULK_UPSERT_PATH;
}

/**
 * The application's JSON body parser. While the bulk route is mounted
 * (`bulkRouteMounted`), it skips a POST to the bulk path: that route parses its
 * own body after authentication, with its own limit. Any other request on that
 * path, and every request when the route is not mounted, is parsed here.
 */
export function globalJsonBodyParser(
  limit: string = '1mb',
  options: { bulkRouteMounted?: boolean } = {},
): RequestHandler {
  const parse = express.json({ limit });
  const skipBulk = options.bulkRouteMounted === true;
  return (req, res, next) =>
    skipBulk && req.method === 'POST' && isBulkUpsertPath(req) ? next() : parse(req, res, next);
}

// ─── Validation ───

/** One problem with the batch. `index` is -1 for a batch-level problem. */
export interface BulkIssue {
  index: number;
  code: string;
  field?: string;
}

export type BulkValidation =
  | { ok: true; batchId: string; ops: BulkOperation[]; compareProperty?: string }
  | { ok: false; status: 400 | 413; issues: BulkIssue[] };

/**
 * Checks the whole body. Any single issue rejects the batch; storage is not
 * called. Returns at most the issues found, never a property value.
 */
export function validateBulkBody(
  body: unknown,
  schema: ParsedSchema,
  cfg: BulkRouteConfig,
): BulkValidation {
  if (!isRecord(body)) {
    return { ok: false, status: 400, issues: [{ index: -1, code: 'INVALID_BODY' }] };
  }
  const issues: BulkIssue[] = [];
  const allowed: ReadonlySet<string> = new Set(cfg.types);

  for (const key of Object.keys(body)) {
    if (key === 'tenantId') issues.push({ index: -1, code: 'TENANT_IN_BODY', field: key });
    else if (!TOP_LEVEL_KEYS.has(key))
      issues.push({ index: -1, code: 'UNKNOWN_FIELD', field: key });
  }

  const batchIdRaw = body['batchId'];
  if (batchIdRaw === undefined) issues.push({ index: -1, code: 'REQUIRED', field: 'batchId' });
  else if (!isId(batchIdRaw)) issues.push({ index: -1, code: 'INVALID_ID', field: 'batchId' });

  let compareProperty: string | undefined;
  const compareRaw = body['compareProperty'];
  if (compareRaw !== undefined) {
    if (typeof compareRaw === 'string' && compareRaw.length > 0) compareProperty = compareRaw;
    else issues.push({ index: -1, code: 'INVALID_VALUE', field: 'compareProperty' });
  }

  const operations = body['operations'];
  if (!Array.isArray(operations)) {
    issues.push({ index: -1, code: 'REQUIRED', field: 'operations' });
    return { ok: false, status: 400, issues };
  }
  if (operations.length > cfg.maxOps) {
    return { ok: false, status: 413, issues: [{ index: -1, code: 'BATCH_TOO_LARGE' }] };
  }
  if (operations.length === 0) issues.push({ index: -1, code: 'REQUIRED', field: 'operations' });

  const valid: { index: number; op: BulkOperation }[] = [];
  const seen = new Set<string>();
  const fromGroups = new Map<string, boolean>(); // `${linkType}|${from}` -> a re-target seen
  const tupleTypes: ReadonlySet<string> = new Set(cfg.tupleLinkTypes);
  operations.forEach((raw: unknown, index: number) => {
    const op = validateOperation(raw, index, schema, allowed, tupleTypes, issues);
    if (op === null) return;
    const key = operationKey(op);
    if (seen.has(key)) issues.push({ index, code: 'DUPLICATE_KEY' });
    else seen.add(key);
    if (op.type === 'upsertLink') {
      // Two operations from one object, one of them a re-target: which target wins is not defined.
      const group = `${op.linkType}\u0000${op.fromId}`;
      const prior = fromGroups.get(group);
      const replace = op.replaceExisting === true;
      if (prior !== undefined && (replace || prior)) {
        issues.push({ index, code: 'DUPLICATE_KEY', field: 'from' });
      }
      fromGroups.set(group, (prior ?? false) || replace);
    }
    valid.push({ index, op });
  });

  if (compareProperty !== undefined) {
    for (const { index, op } of valid) {
      if (op.type !== 'upsertObject') continue;
      const type = schema.objectTypes.find((t) => t.name === op.objectType);
      const declared =
        type !== undefined &&
        storedFields(type.fields, 'object').some((f) => f.name === compareProperty);
      if (!declared) {
        issues.push({ index, code: 'UNKNOWN_PROPERTY', field: 'compareProperty' });
      } else if (
        op.properties[compareProperty] === undefined ||
        op.properties[compareProperty] === null
      ) {
        // With compareProperty, every object of the batch carries it.
        issues.push({ index, code: 'REQUIRED', field: compareProperty });
      }
    }
  }

  if (issues.length > 0 || batchIdRaw === undefined || !isId(batchIdRaw)) {
    return { ok: false, status: 400, issues };
  }
  return {
    ok: true,
    batchId: batchIdRaw,
    ops: valid.map((v) => v.op),
    ...(compareProperty !== undefined ? { compareProperty } : {}),
  };
}

function validateOperation(
  raw: unknown,
  index: number,
  schema: ParsedSchema,
  allowed: ReadonlySet<string>,
  tupleTypes: ReadonlySet<string>,
  issues: BulkIssue[],
): BulkOperation | null {
  const before = issues.length;
  const add = (code: string, field?: string): void => {
    issues.push(field === undefined ? { index, code } : { index, code, field });
  };
  if (!isRecord(raw)) {
    add('INVALID_OPERATION');
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'tenantId')) add('TENANT_IN_BODY', 'tenantId');

  let op: BulkOperation | null = null;
  if (raw['op'] === 'upsertObject') op = objectOperation(raw, schema, allowed, add);
  else if (raw['op'] === 'upsertLink') op = linkOperation(raw, schema, allowed, tupleTypes, add);
  else if (raw['op'] === 'deleteObject')
    op = deleteObjectOperation(raw, schema, allowed, tupleTypes, add);
  else if (raw['op'] === 'deleteLink')
    op = deleteLinkOperation(raw, schema, allowed, tupleTypes, add);
  else add('INVALID_OPERATION', 'op');

  return issues.length === before ? op : null;
}

function objectOperation(
  raw: Record<string, unknown>,
  schema: ParsedSchema,
  allowed: ReadonlySet<string>,
  add: (code: string, field?: string) => void,
): BulkOperation | null {
  checkKeys(raw, ['op', 'type', 'id', 'properties'], ['op', 'type', 'id', 'properties'], add);
  const typeName = raw['type'];
  const objectType = schema.objectTypes.find((t) => t.name === typeName);
  if (typeName !== undefined && objectType === undefined) add('TYPE_NOT_FOUND', 'type');
  const id = raw['id'];
  if (id !== undefined && !isId(id)) add('INVALID_ID', 'id');
  if (objectType === undefined) return null;
  if (!allowed.has(objectType.name)) {
    add('TYPE_NOT_ALLOWED', 'type');
    return null;
  }

  const properties = validateProperties(
    raw['properties'],
    objectType.fields,
    'object',
    schema,
    add,
  );
  if (!isId(id) || properties === null) return null;
  return { type: 'upsertObject', objectType: objectType.name, id, properties };
}

function linkOperation(
  raw: Record<string, unknown>,
  schema: ParsedSchema,
  allowed: ReadonlySet<string>,
  tupleTypes: ReadonlySet<string>,
  add: (code: string, field?: string) => void,
): BulkOperation | null {
  checkKeys(
    raw,
    ['op', 'linkType', 'from', 'to', 'id', 'properties', 'replaceExisting'],
    ['op', 'linkType', 'from', 'to'],
    add,
  );
  const linkTypeName = raw['linkType'];
  const linkType = schema.linkTypes.find((t) => t.name === linkTypeName);
  if (linkTypeName !== undefined && linkType === undefined) add('TYPE_NOT_FOUND', 'linkType');
  for (const key of ['from', 'to', 'id'] as const) {
    if (raw[key] !== undefined && !isId(raw[key])) add('INVALID_ID', key);
  }
  if (linkType === undefined) return null;
  if (!allowed.has(linkType.name)) {
    add('TYPE_NOT_ALLOWED', 'linkType');
    return null;
  }

  // A re-target: MANY_TO_ONE only, and refused on a tuple link type (fail closed).
  let replaceExisting = false;
  const replaceRaw = raw['replaceExisting'];
  if (replaceRaw !== undefined) {
    if (typeof replaceRaw !== 'boolean') {
      add('INVALID_VALUE', 'replaceExisting');
      return null;
    }
    if (replaceRaw) {
      if (linkType.cardinality !== 'MANY_TO_ONE') {
        add('INVALID_VALUE', 'replaceExisting');
        return null;
      }
      if (tupleTypes.has(linkType.name)) {
        add('TYPE_NOT_ALLOWED', 'linkType');
        return null;
      }
      replaceExisting = true;
    }
  }

  const properties =
    raw['properties'] === undefined
      ? {}
      : validateProperties(raw['properties'], linkType.fields, 'link', schema, add);
  const from = raw['from'];
  const to = raw['to'];
  const id = raw['id'];
  if (!isId(from) || !isId(to) || properties === null) return null;
  if (id !== undefined && !isId(id)) return null;
  return {
    type: 'upsertLink',
    linkType: linkType.name,
    fromId: from,
    toId: to,
    ...(id !== undefined ? { id } : {}),
    properties,
    ...(replaceExisting ? { replaceExisting: true } : {}),
  };
}

/** A type that is an endpoint of a tuple link type: its delete would cascade tuple links, which are not revoked yet. */
function isTupleEndpoint(
  typeName: string,
  schema: ParsedSchema,
  tupleTypes: ReadonlySet<string>,
): boolean {
  return schema.linkTypes.some(
    (l) => tupleTypes.has(l.name) && (l.from === typeName || l.to === typeName),
  );
}

function deleteObjectOperation(
  raw: Record<string, unknown>,
  schema: ParsedSchema,
  allowed: ReadonlySet<string>,
  tupleTypes: ReadonlySet<string>,
  add: (code: string, field?: string) => void,
): BulkOperation | null {
  checkKeys(raw, ['op', 'type', 'id'], ['op', 'type', 'id'], add);
  const typeName = raw['type'];
  const objectType = schema.objectTypes.find((t) => t.name === typeName);
  if (typeName !== undefined && objectType === undefined) add('TYPE_NOT_FOUND', 'type');
  const id = raw['id'];
  if (id !== undefined && !isId(id)) add('INVALID_ID', 'id');
  if (objectType === undefined) return null;
  if (!allowed.has(objectType.name) || isTupleEndpoint(objectType.name, schema, tupleTypes)) {
    add('TYPE_NOT_ALLOWED', 'type');
    return null;
  }
  if (!isId(id)) return null;
  return { type: 'deleteObject', objectType: objectType.name, id, mode: 'soft' };
}

/** A link delete takes its key: `id`, or both endpoints, whose derived key is the key. */
function deleteLinkOperation(
  raw: Record<string, unknown>,
  schema: ParsedSchema,
  allowed: ReadonlySet<string>,
  tupleTypes: ReadonlySet<string>,
  add: (code: string, field?: string) => void,
): BulkOperation | null {
  checkKeys(raw, ['op', 'linkType', 'id', 'from', 'to'], ['op', 'linkType'], add);
  const linkTypeName = raw['linkType'];
  const linkType = schema.linkTypes.find((t) => t.name === linkTypeName);
  if (linkTypeName !== undefined && linkType === undefined) add('TYPE_NOT_FOUND', 'linkType');
  for (const key of ['from', 'to', 'id'] as const) {
    if (raw[key] !== undefined && !isId(raw[key])) add('INVALID_ID', key);
  }
  // Exactly one key form: the id alone, or both endpoints.
  const byId = raw['id'] !== undefined;
  const byEnds = raw['from'] !== undefined || raw['to'] !== undefined;
  const bothEnds = raw['from'] !== undefined && raw['to'] !== undefined;
  if (byId === byEnds || (byEnds && !bothEnds)) add('INVALID_OPERATION');
  if (linkType === undefined) return null;
  if (!allowed.has(linkType.name) || tupleTypes.has(linkType.name)) {
    add('TYPE_NOT_ALLOWED', 'linkType');
    return null;
  }
  const id = raw['id'];
  if (byId) {
    if (!isId(id)) return null;
    return { type: 'deleteLink', linkType: linkType.name, id };
  }
  const from = raw['from'];
  const to = raw['to'];
  if (!isId(from) || !isId(to)) return null;
  return {
    type: 'deleteLink',
    linkType: linkType.name,
    id: deriveLinkKey(linkType.name, from, to),
  };
}

/** Unknown keys and missing required keys in one operation. `tenantId` is reported by the caller. */
function checkKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  add: (code: string, field?: string) => void,
): void {
  for (const key of Object.keys(raw)) {
    if (key === 'tenantId') continue;
    if (!allowed.includes(key)) add('UNKNOWN_FIELD', key);
  }
  for (const key of required) {
    if (raw[key] === undefined) add('REQUIRED', key);
  }
}

/**
 * Stored fields of a type: declared fields minus the key (`id`, `@primary`),
 * computed fields and virtual link fields. A link's `id` is its key, never a property.
 */
function storedFields(fields: FieldDefinition[], kind: 'object' | 'link'): FieldDefinition[] {
  return fields.filter((f) => {
    if (f.name === 'id') return false;
    if (kind === 'link') return true;
    return !f.directives.some(
      (d) => d.kind === 'primary' || d.kind === 'computed' || d.kind === 'link',
    );
  });
}

function validateProperties(
  raw: unknown,
  fields: FieldDefinition[],
  kind: 'object' | 'link',
  schema: ParsedSchema,
  add: (code: string, field?: string) => void,
): Record<string, unknown> | null {
  if (!isRecord(raw)) {
    add('INVALID_VALUE', 'properties');
    return null;
  }
  const stored = new Map(storedFields(fields, kind).map((f) => [f.name, f]));
  let ok = true;
  for (const key of Object.keys(raw)) {
    if (key.startsWith('_') || key === 'id') {
      add('PROTECTED_FIELD', key);
      ok = false;
      continue;
    }
    const field = stored.get(key);
    if (field === undefined) {
      const declared = fields.some((f) => f.name === key);
      add(declared ? 'PROTECTED_FIELD' : 'UNKNOWN_PROPERTY', key);
      ok = false;
      continue;
    }
    const code = valueCode(raw[key], field, schema.enums);
    if (code !== null) {
      add(code, key);
      ok = false;
    }
  }
  for (const [name, field] of stored) {
    const value = raw[name];
    if ((value === undefined || value === null) && field.type.nonNull) {
      add('REQUIRED', name);
      ok = false;
    }
  }
  return ok ? raw : null;
}

/** The code for a value that does not fit its field, or null when it fits (or is absent). */
function valueCode(value: unknown, field: FieldDefinition, enums: EnumDefinition[]): string | null {
  if (value === undefined || value === null) return null;
  if (field.type.isList) return 'UNSUPPORTED_TYPE';
  const name = field.type.name;
  const enumDef = enums.find((e) => e.name === name);
  if (enumDef !== undefined) {
    return typeof value === 'string' && enumDef.values.some((v) => v.name === value)
      ? null
      : 'INVALID_VALUE';
  }
  switch (name) {
    case 'String':
    case 'ID':
    case 'NHSNumber':
    case 'ODS':
    case 'SNOMED':
    case 'Email':
    case 'Phone':
    case 'URL':
    case 'Markdown':
      if (typeof value !== 'string' || !isCleanText(value)) return 'INVALID_VALUE';
      return Buffer.byteLength(value, 'utf8') <= MAX_STRING_BYTES ? null : 'VALUE_TOO_LARGE';
    case 'Int':
      return typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= -2147483648 &&
        value <= 2147483647
        ? null
        : 'INVALID_VALUE';
    case 'Float':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'INVALID_VALUE';
    case 'Boolean':
      return typeof value === 'boolean' ? null : 'INVALID_VALUE';
    case 'DateTime':
      return typeof value === 'string' &&
        DATE_TIME_PATTERN.test(value) &&
        !Number.isNaN(Date.parse(value))
        ? null
        : 'INVALID_VALUE';
    case 'Date':
      return typeof value === 'string' && isCalendarDate(value) ? null : 'INVALID_VALUE';
    case 'JSON':
      return jsonIsClean(value) ? null : 'INVALID_VALUE';
    default:
      return 'UNSUPPORTED_TYPE';
  }
}

/** Text Postgres and the platform cannot store: a NUL, or a lone surrogate. */
function isCleanText(value: string): boolean {
  return !value.includes('\u0000') && !LONE_SURROGATE.test(value);
}

/**
 * Every string in a JSON value, and every object key, is clean text, and the
 * value nests no deeper than MAX_JSON_DEPTH containers. Walks with an explicit
 * stack, so the check itself cannot exhaust the call stack. The depth cap keeps
 * the store's recursive JSON serializer, which runs later, from overflowing.
 */
function jsonIsClean(root: unknown): boolean {
  const stack: { node: unknown; level: number }[] = [{ node: root, level: 0 }];
  while (stack.length > 0) {
    const { node, level } = stack.pop()!;
    if (typeof node === 'string') {
      if (!isCleanText(node)) return false;
    } else if (Array.isArray(node)) {
      if (level + 1 > MAX_JSON_DEPTH) return false;
      for (const item of node) stack.push({ node: item, level: level + 1 });
    } else if (node !== null && typeof node === 'object') {
      if (level + 1 > MAX_JSON_DEPTH) return false;
      for (const [key, item] of Object.entries(node)) {
        if (!isCleanText(key)) return false;
        stack.push({ node: item, level: level + 1 });
      }
    }
  }
  return true;
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** One row per key: an upsert and a delete of the same object or link are the same key. */
function operationKey(op: BulkOperation): string {
  if (op.type === 'upsertObject' || op.type === 'deleteObject') {
    return `object\u0000${op.objectType}\u0000${op.id}`;
  }
  if (op.type === 'upsertLink') {
    return `link\u0000${op.linkType}\u0000${op.id ?? deriveLinkKey(op.linkType, op.fromId, op.toId)}`;
  }
  if (op.type === 'deleteLink') return `link\u0000${op.linkType}\u0000${op.id}`;
  return op.type;
}

// ─── Audit scope ───

interface AuditScope {
  batchId: string;
  operationCount: number;
  operationKinds: OperationKinds;
  objectTypes: string[];
  linkTypes: string[];
}

const EMPTY_SCOPE: AuditScope = {
  batchId: '',
  operationCount: 0,
  operationKinds: NO_OPERATIONS,
  objectTypes: [],
  linkTypes: [],
};

/**
 * What an audit record says about a body, read from the raw body so that a
 * rejected batch is recorded too. Only schema type names and a valid batch id
 * are kept: nothing a caller typed that the schema does not know.
 */
function auditScope(body: unknown, schema: ParsedSchema): AuditScope {
  const record = isRecord(body) ? body : {};
  const batch = record['batchId'];
  const ops: unknown[] = Array.isArray(record['operations']) ? record['operations'] : [];
  const objectNames = new Set(schema.objectTypes.map((t) => t.name));
  const linkNames = new Set(schema.linkTypes.map((t) => t.name));
  const objectTypes: string[] = [];
  const linkTypes: string[] = [];
  const operationKinds: OperationKinds = { ...NO_OPERATIONS };
  for (const op of ops) {
    if (!isRecord(op)) continue;
    const type = op['type'];
    const linkType = op['linkType'];
    const kind = op['op'];
    if (
      kind === 'upsertObject' ||
      kind === 'deleteObject' ||
      kind === 'upsertLink' ||
      kind === 'deleteLink'
    ) {
      operationKinds[kind] += 1;
    }
    if (kind === 'upsertLink' && op['replaceExisting'] === true)
      operationKinds.replaceExisting += 1;
    if (
      (kind === 'upsertObject' || kind === 'deleteObject') &&
      typeof type === 'string' &&
      objectNames.has(type) &&
      !objectTypes.includes(type)
    ) {
      objectTypes.push(type);
    }
    if (
      (kind === 'upsertLink' || kind === 'deleteLink') &&
      typeof linkType === 'string' &&
      linkNames.has(linkType) &&
      !linkTypes.includes(linkType)
    ) {
      linkTypes.push(linkType);
    }
  }
  return {
    batchId: isId(batch) ? batch : '',
    operationCount: ops.length,
    operationKinds,
    objectTypes,
    linkTypes,
  };
}

// ─── Handler ───

/**
 * Runs the batch for an authenticated, authorised caller: validate, write
 * atomically, mint tuples, audit, respond. Authentication, the rate limiter and
 * the gate are applied by mountBulkUpsertRoute before this runs.
 */
export async function handleBulkUpsert(
  body: unknown,
  user: AuthenticatedUserInfo,
  deps: BulkDeps,
  cfg: BulkRouteConfig,
  traceId: string = randomUUID(),
): Promise<RestResponse> {
  const scope = auditScope(body, deps.schema);
  const checked = validateBulkBody(body, deps.schema, cfg);

  if (!checked.ok) {
    if (checked.status === 413)
      return batchTooLarge(`A batch holds at most ${cfg.maxOps} operations`);
    const errorCodes = [...new Set(checked.issues.map((i) => i.code))];
    await tryAudit(deps, user, {
      result: 'error',
      scope,
      objects: ZERO_OBJECT_COUNTS,
      links: ZERO_LINK_COUNTS,
      tuples: { minted: 0, failed: 0 },
      errorCodes,
    });
    return validationFailed(checked.issues);
  }

  const ctx: RequestContext = { tenantId: user.tenantId, actorId: user.id, traceId };
  let result: BulkMutationResult;
  try {
    result = await deps.storage.bulkMutate(ctx, {
      idempotencyKey: checked.batchId,
      atomic: true,
      operations: checked.ops,
      ...(checked.compareProperty !== undefined
        ? { compareProperty: checked.compareProperty }
        : {}),
    });
  } catch (err) {
    const failure = storageFailure(err);
    logFailure('bulk upsert refused by storage', err);
    await tryAudit(deps, user, {
      result: 'error',
      scope,
      objects: ZERO_OBJECT_COUNTS,
      links: ZERO_LINK_COUNTS,
      tuples: { minted: 0, failed: 0 },
      errorCodes: [failure.code],
    });
    return failure.response;
  }

  const counts = countsOf(result.upsert);
  const tuples = await mintTuples(result.upsert?.createdLinks ?? [], deps, cfg);
  const audited = await tryAudit(deps, user, {
    result: 'success',
    scope: withCascadedTypes(scope, result.upsert?.deletedLinks ?? []),
    objects: counts.objects,
    links: counts.links,
    tuples,
  });
  if (!audited) {
    return errorResponse(
      'AUDIT_WRITE_FAILED',
      'system',
      'The batch was written but its audit record could not be saved. Retry the batch.',
      true,
      500,
    );
  }
  return {
    status: 200,
    body: {
      data: {
        batchId: checked.batchId,
        objects: counts.objects,
        links: counts.links,
        tuples,
      },
    },
  };
}

/** Response and audit counts of a batch: every key is present, and 0 when the batch does not use it. */
function countsOf(upsert: BulkMutationResult['upsert']): {
  objects: AuditObjectCounts;
  links: AuditLinkCounts;
} {
  if (upsert === undefined)
    return { objects: { ...ZERO_OBJECT_COUNTS }, links: { ...ZERO_LINK_COUNTS } };
  return {
    objects: {
      created: upsert.objects.created,
      updated: upsert.objects.updated,
      unchanged: upsert.objects.unchanged,
      deleted: upsert.objects.deleted ?? 0,
    },
    links: {
      created: upsert.links.created,
      updated: upsert.links.updated,
      unchanged: upsert.links.unchanged,
      deleted: upsert.links.deleted ?? 0,
      replaced: upsert.linksReplaced,
      cascaded: upsert.linksCascaded,
    },
  };
}

/** The batch's link types, with those a delete's cascade reached added to the ones the body named. */
function withCascadedTypes(scope: AuditScope, deleted: BulkCreatedLink[]): AuditScope {
  const linkTypes = [...scope.linkTypes];
  for (const link of deleted) {
    if (!linkTypes.includes(link.linkType)) linkTypes.push(link.linkType);
  }
  return { ...scope, linkTypes };
}

/**
 * Tuples for links this batch created or revived, for link types the deployment
 * lists for tuples and that the map knows. The relation, subject and object
 * follow the action pipeline's syncLinkTuple. A subject of the OpenFGA user type
 * is never minted. Best effort: a failure is counted, never thrown.
 */
async function mintTuples(
  createdLinks: BulkCreatedLink[],
  deps: BulkDeps,
  cfg: BulkRouteConfig,
): Promise<{ minted: number; failed: number }> {
  const tupleTypes: ReadonlySet<string> = new Set(cfg.tupleLinkTypes);
  const tuples: { user: string; relation: string; object: string }[] = [];
  for (const link of createdLinks) {
    if (!tupleTypes.has(link.linkType)) continue;
    const mapping = deps.linkTupleMap?.get(link.linkType);
    if (mapping === undefined || mapping.toType === FGA_USER_TYPE) continue;
    tuples.push({
      user: `${mapping.toType}:${link.toId}`,
      relation: mapping.relation,
      object: `${mapping.fromType}:${link.fromId}`,
    });
  }
  if (tuples.length === 0) return { minted: 0, failed: 0 };
  try {
    return await deps.authorizationService.writeRelationships(tuples);
  } catch (err) {
    logFailure('relationship tuple write failed', err);
    return { minted: 0, failed: tuples.length };
  }
}

// ─── Audit ───

interface AuditFacts {
  result: 'success' | 'error' | 'denied';
  scope: AuditScope;
  objects?: AuditObjectCounts;
  links?: AuditLinkCounts;
  tuples: { minted: number; failed: number };
  errorCodes?: string[];
  denialReason?: string;
}

/** Writes the batch's audit record. Returns false (after logging the code only) when it cannot be saved. */
async function tryAudit(
  deps: BulkDeps,
  user: AuthenticatedUser | AuthenticatedUserInfo,
  facts: AuditFacts,
): Promise<boolean> {
  const bulk: BulkAuditSummary = {
    tenantId: user.tenantId,
    ...(user.clientId !== undefined ? { clientId: user.clientId } : {}),
    batchId: facts.scope.batchId,
    operationCount: facts.scope.operationCount,
    objects: facts.objects ?? ZERO_OBJECT_COUNTS,
    links: facts.links ?? ZERO_LINK_COUNTS,
    operationKinds: facts.scope.operationKinds,
    objectTypes: facts.scope.objectTypes,
    linkTypes: facts.scope.linkTypes,
    tuples: facts.tuples,
    ...(facts.errorCodes !== undefined && facts.errorCodes.length > 0
      ? { errorCodes: facts.errorCodes }
      : {}),
  };
  const detail: AuditDetail = {
    result: facts.result,
    ...(facts.denialReason !== undefined ? { denialReason: facts.denialReason } : {}),
    bulk,
  };
  try {
    await deps.auditWriter.write({
      actor: { type: 'connector', id: user.id, roles: user.roles },
      operation: {
        type: 'action',
        actionType: 'bulk.upsert',
        ...(facts.scope.batchId !== '' ? { actionId: facts.scope.batchId } : {}),
      },
      detail,
    });
    return true;
  } catch (err) {
    logFailure('bulk upsert audit write failed', err);
    return false;
  }
}

/**
 * Admits at most one denied audit record per principal per minute. Bounded:
 * expired minutes are dropped first, then the oldest entry when still full.
 */
export class DeniedAuditThrottle {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = DENIED_AUDIT_MAX_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  /** True when a denied record for this principal may be written in this minute. */
  admit(principalId: string, now: number = Date.now()): boolean {
    const minute = Math.floor(now / MINUTE_MS);
    const key = `${principalId}\u0000${minute}`;
    if (this.entries.has(key)) return false;
    if (this.entries.size >= this.maxEntries) {
      for (const [k, m] of this.entries) if (m < minute) this.entries.delete(k);
    }
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, minute);
    return true;
  }

  size(): number {
    return this.entries.size;
  }
}

// ─── Responses ───

function errorResponse(
  code: string,
  category: Parameters<typeof createRestErrorResponse>[0]['category'],
  message: string,
  retryable: boolean,
  status?: number,
  details?: Record<string, unknown>,
): RestResponse {
  const response = createRestErrorResponse({ code, category, message, retryable, details });
  return status === undefined ? response : { ...response, status };
}

function unauthenticated(): RestResponse {
  return errorResponse('UNAUTHENTICATED', 'authorization', 'Authentication required', false, 401);
}

function forbidden(): RestResponse {
  return errorResponse(
    'FORBIDDEN',
    'authorization',
    'This client may not perform bulk upserts',
    false,
  );
}

function batchTooLarge(message: string): RestResponse {
  return errorResponse('BATCH_TOO_LARGE', 'validation', message, false, 413);
}

function validationFailed(issues: BulkIssue[]): RestResponse {
  const typeRefused = issues.some((i) => i.code === 'TYPE_NOT_ALLOWED');
  return errorResponse(
    typeRefused ? 'TYPE_NOT_ALLOWED' : 'VALIDATION_ERROR',
    'validation',
    typeRefused
      ? 'The batch names a type this client may not write. Nothing was written.'
      : 'The batch failed validation. Nothing was written.',
    false,
    undefined,
    {
      errorCount: issues.length,
      errors: issues.slice(0, MAX_ERRORS_IN_RESPONSE).map(capIssue),
    },
  );
}

/** An issue for the response: the field name is cut to a fixed length. */
function capIssue(issue: BulkIssue): BulkIssue {
  return issue.field === undefined
    ? { index: issue.index, code: issue.code }
    : { index: issue.index, code: issue.code, field: issue.field.slice(0, MAX_FIELD_CHARS) };
}

/**
 * A storage refusal, mapped to its HTTP status. Only a platform error keeps its
 * message, and a batch timeout is a retryable 503. The failing operation indexes
 * (up to 20) are reported; no key or value is.
 */
function storageFailure(err: unknown): { code: string; response: RestResponse } {
  const client = toClientError(err);
  const details = isPlatformError(err) ? err.details : undefined;
  const errors = failedIndexes(details).map((index) => ({ index, code: client.code }));
  const response = createRestErrorResponse({
    code: client.code,
    category: client.category,
    message: client.message,
    retryable: client.retryable,
    details: { errorCount: 1, errors },
  });
  return {
    code: client.code,
    response: statusOverride(client.code, response),
  };
}

/** A batch timeout is a retryable 503; a cascade over the limit is refused as 413, like a batch that is too large. */
function statusOverride(code: string, response: RestResponse): RestResponse {
  if (code === 'BATCH_TIMEOUT') return { ...response, status: 503 };
  if (code === 'CASCADE_LIMIT_EXCEEDED') return { ...response, status: 413 };
  return response;
}

/** Operation indexes a storage error names: a list, or one index. Negative values mean the batch. */
function failedIndexes(details: Record<string, unknown> | undefined): number[] {
  if (details === undefined) return [];
  const list = details['operationIndexes'];
  if (Array.isArray(list)) {
    return list
      .filter((i): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0)
      .slice(0, MAX_ERRORS_IN_RESPONSE);
  }
  const one = details['operationIndex'];
  return typeof one === 'number' && Number.isInteger(one) && one >= 0 ? [one] : [];
}

/** Puts the request's traceId into an error envelope. Success bodies are unchanged. */
function withTraceId(response: RestResponse, traceId: string): RestResponse {
  const body = response.body as { error?: Record<string, unknown> };
  if (body?.error === undefined) return response;
  return { ...response, body: { ...body, error: { ...body.error, traceId } } } as RestResponse;
}

// ─── Logging ───

function logFailure(message: string, err: unknown): void {
  logger.error(safeErrorFields(err), message);
}

/** The code and constraint of an error, and nothing else: messages can echo values. */
function safeErrorFields(err: unknown): { code?: string; constraint?: string } {
  if (typeof err !== 'object' || err === null) return {};
  const code = (err as { code?: unknown }).code;
  const constraint = (err as { constraint?: unknown }).constraint;
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof constraint === 'string' ? { constraint } : {}),
  };
}

// ─── Mounting ───

/**
 * Refuses to start unless both endpoint types of every tuple link type are in
 * BULK_UPSERT_TYPES. A tuple lets its subject act on the object, so an endpoint
 * outside the allowlist would grant a relation on an existing object of a type
 * the bridge may not write. Checked against the schema: the tuple map holds
 * snake_case OpenFGA names, not the schema's type names.
 */
export function assertTupleEndpointsAllowed(cfg: BulkRouteConfig, schema: ParsedSchema): void {
  const allowed: ReadonlySet<string> = new Set(cfg.types);
  for (const linkName of cfg.tupleLinkTypes) {
    const link = schema.linkTypes.find((lt) => lt.name === linkName);
    if (link === undefined) {
      throw new Error('BULK_UPSERT_TUPLE_LINK_TYPES names a link type the schema does not declare');
    }
    for (const endpoint of [link.from, link.to]) {
      if (!allowed.has(endpoint)) {
        throw new Error(
          `BULK_UPSERT_TYPES must include ${endpoint}: it is an endpoint of a BULK_UPSERT_TUPLE_LINK_TYPES link`,
        );
      }
    }
  }
}

/**
 * Mounts POST /api/v1/bulk/upsert. The route owns its body parser (server.ts
 * skips the global parser for this path, see globalJsonBodyParser) so that
 * parsing happens after authentication.
 */
export function mountBulkUpsertRoute(app: Express, deps: BulkDeps, opts: MountOptions): void {
  const { authenticator, cfg } = opts;
  assertTupleEndpointsAllowed(cfg, deps.schema);
  const parseJson = express.json({ limit: cfg.maxBytes });
  const throttle = new DeniedAuditThrottle();

  app.post(BULK_UPSERT_PATH, async (req: Request, res: Response) => {
    const traceId = randomUUID();
    const reply = (r: RestResponse): void => {
      const traced = withTraceId(r, traceId);
      res.status(traced.status).json(traced.body);
    };
    try {
      const token = bearerToken(req);
      if (token === null) {
        reply(unauthenticated());
        return;
      }

      let user: AuthenticatedUser;
      try {
        user = await authenticator.authenticate(token);
      } catch {
        reply(unauthenticated());
        return;
      }

      const refusal = refusalOf(user, cfg);
      if (refusal !== null) {
        if (throttle.admit(user.id)) {
          await tryAudit(deps, user, {
            result: 'denied',
            scope: EMPTY_SCOPE,
            tuples: { minted: 0, failed: 0 },
            errorCodes: ['FORBIDDEN'],
            denialReason: refusal,
          });
        }
        reply(forbidden());
        return;
      }

      const limit = await deps.rateLimiter.check({
        tenantId: user.tenantId,
        principalId: user.id,
      } as RateLimitIdentity);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(Math.ceil((limit.resetAt - Date.now()) / 1000)));
        reply(errorResponse('RATE_LIMITED', 'rate_limit', 'Rate limit exceeded', true));
        return;
      }

      const parsed = await parseBody(req, res, parseJson);
      if (!parsed.ok && parsed.tooLarge) {
        reply(batchTooLarge('The request body is larger than the configured limit'));
        return;
      }
      reply(await handleBulkUpsert(parsed.ok ? req.body : undefined, user, deps, cfg, traceId));
    } catch (err) {
      logFailure('bulk upsert failed unexpectedly', err);
      reply(errorResponse('INTERNAL_ERROR', 'system', 'An internal error occurred', true));
    }
  });
}

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token === '' ? null : token;
}

/** Why the caller may not bulk upsert, or null when it may. */
function refusalOf(user: AuthenticatedUser, cfg: BulkRouteConfig): string | null {
  if (user.clientId === undefined || !cfg.clientIds.includes(user.clientId)) {
    return 'caller is not an allowed bulk upsert client';
  }
  if (!cfg.tenants.includes(user.tenantId)) return 'tenant is not allowed to bulk upsert';
  if (!user.roles.includes(cfg.role)) return 'caller lacks the bulk upsert role';
  return null;
}

type ParseResult = { ok: true } | { ok: false; tooLarge: boolean };

function parseBody(req: Request, res: Response, parser: RequestHandler): Promise<ParseResult> {
  return new Promise((resolve) => {
    parser(req, res, ((err?: unknown) => {
      if (err === undefined || err === null) resolve({ ok: true });
      else resolve({ ok: false, tooLarge: isTooLarge(err) });
    }) as NextFunction);
  });
}

function isTooLarge(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  return (
    (err as { type?: unknown }).type === 'entity.too.large' ||
    (err as { status?: unknown }).status === 413
  );
}

// ─── Small helpers ───

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}
