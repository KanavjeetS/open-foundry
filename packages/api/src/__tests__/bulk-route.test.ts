/**
 * Tests for POST /api/v1/bulk/upsert (connector bulk loads).
 *
 * Mounted on a bare express app with a real MemoryStorageProvider, a fake
 * authenticator and a fake OpenFGA writer. The route parses its own body, so
 * no global JSON parser is involved (server.ts skips this path).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import type { Express } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { OpenFoundryError } from '@openfoundry/spi';
import type { RequestContext } from '@openfoundry/spi';
import {
  AuditWriter,
  AuthenticationError,
  AuthorizationService,
  MemoryAuditStore,
} from '@openfoundry/security';
import type { AuthenticatedUser } from '@openfoundry/security';
import { toOntologySchema } from '../schema-loader.js';
import type { RateLimiter } from '../governance/index.js';
import { parseBulkConfig, mountBulkUpsertRoute } from '../rest/bulk-route.js';
import type { BulkDeps, BulkRouteConfig } from '../rest/bulk-route.js';

// ─── Schema ───

const ODL = `
extend schema @namespace(name: "ct.bulk", version: "0.1.0")

type Invoice @objectType {
  id: ID! @primary
  amountEur: Float!
  status: InvoiceStatus
  note: String
  issuedOn: Date
  loadedAt: DateTime
  ontHash: String
  payload: JSON
  count: Int
  active: Boolean
  lines: [String]
  label: String @computed(fn: "invoiceLabel")
}

type Supplier @objectType {
  id: ID! @primary
  name: String!
}

enum InvoiceStatus {
  OPEN
  PAID
  VOID
}

type BilledBy @linkType(from: "Invoice", to: "Supplier", cardinality: MANY_TO_ONE) {
  id: ID! @primary
  note: String
}

type Tagged @linkType(from: "Invoice", to: "Supplier", cardinality: MANY_TO_MANY) {
  id: ID! @primary
}
`;

const TENANT = 'ct';
const CTX: RequestContext = { tenantId: TENANT, actorId: 'test', traceId: 'trace-test' };

const LINK_TUPLE_MAP = new Map([
  ['BilledBy', { relation: 'billed_by', fromType: 'Invoice', toType: 'Supplier' }],
]);

// ─── Users ───

function user(overrides: Partial<AuthenticatedUser>): AuthenticatedUser {
  return {
    id: 'svc-ct-bridge',
    name: 'ct bridge',
    email: '',
    roles: ['bridge'],
    groups: [],
    tenantId: TENANT,
    clientId: 'ct-bridge',
    ...overrides,
  };
}

const USERS: Record<string, AuthenticatedUser> = {
  'token-bridge': user({}),
  'token-no-role': user({ roles: ['viewer'] }),
  'token-other-client': user({ clientId: 'openfoundry' }),
};

const authenticator = {
  async authenticate(token: string): Promise<AuthenticatedUser> {
    const u = USERS[token];
    if (!u) throw new AuthenticationError('INVALID_TOKEN', 'Token is invalid.');
    return u;
  },
};

const ALLOW_ALL: RateLimiter = {
  check: () => ({ allowed: true, remaining: 100, resetAt: Date.now() + 60_000 }),
};

// ─── Harness ───

const PARSED: ParsedSchema = parseOdl(ODL);

const CONFIG: BulkRouteConfig = parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'ct-bridge' })!;

interface Harness {
  url: string;
  storage: MemoryStorageProvider;
  bulkSpy: ReturnType<typeof vi.spyOn>;
  auditStore: MemoryAuditStore;
  /** Spy on the authorization service's writeRelationships. */
  tupleWriteSpy: ReturnType<typeof vi.spyOn>;
  /** Number of tuples in each OpenFGA writeTuples request. */
  fgaWrites: number[];
  close(): Promise<void>;
}

interface HarnessOptions {
  auditWriter?: BulkDeps['auditWriter'];
  authorizationService?: BulkDeps['authorizationService'];
  storage?: MemoryStorageProvider;
}

async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  let storage = opts.storage;
  if (!storage) {
    storage = new MemoryStorageProvider();
    await storage.applySchema(CTX, toOntologySchema(PARSED));
  }
  const bulkSpy = vi.spyOn(storage, 'bulkMutate');

  const auditStore = new MemoryAuditStore();
  const auditWriter = opts.auditWriter ?? new AuditWriter(auditStore);

  // The real AuthorizationService over a fake OpenFGA client that records the
  // size of each writeTuples request, so chunking is observed end to end.
  const fgaWrites: number[] = [];
  const fga = {
    async check() {
      return { allowed: false };
    },
    async listObjects() {
      return { objects: [] };
    },
    async writeTuples(tuples: unknown[]) {
      fgaWrites.push(tuples.length);
      return {};
    },
    async deleteTuples() {
      return {};
    },
  };
  const authorizationService = opts.authorizationService ?? new AuthorizationService(fga, []);
  const tupleWriteSpy = vi.spyOn(authorizationService, 'writeRelationships');

  const app: Express = express();
  mountBulkUpsertRoute(
    app,
    {
      storage,
      schema: PARSED,
      auditWriter,
      authorizationService,
      linkTupleMap: LINK_TUPLE_MAP,
      rateLimiter: ALLOW_ALL,
    },
    { authenticator, isDev: true, cfg: CONFIG },
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    storage,
    bulkSpy,
    auditStore,
    tupleWriteSpy,
    fgaWrites,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

interface Reply {
  status: number;
  body: Record<string, any>;
  text: string;
}

async function post(
  h: Harness,
  payload: unknown,
  opts: { token?: string | null; raw?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const token = opts.token === undefined ? 'token-bridge' : opts.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(`${h.url}/api/v1/bulk/upsert`, {
    method: 'POST',
    headers,
    body: opts.raw ?? JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {}, text };
}

// ─── Builders ───

function invoiceOp(id: string, properties: Record<string, unknown> = { amountEur: 10.5 }) {
  return { op: 'upsertObject', type: 'Invoice', id, properties };
}

function supplierOp(id: string, name = 'Supplier') {
  return { op: 'upsertObject', type: 'Supplier', id, properties: { name } };
}

function linkOp(linkType: string, from: string, to: string, extra: Record<string, unknown> = {}) {
  return { op: 'upsertLink', linkType, from, to, ...extra };
}

function batch(batchId: string, operations: unknown[], extra: Record<string, unknown> = {}) {
  return { batchId, operations, ...extra };
}

function errorCodes(reply: Reply): string[] {
  return (reply.body.error.details.errors as { code: string }[]).map((e) => e.code);
}

// ─── Tests ───

describe('parseBulkConfig', () => {
  it('returns null when BULK_UPSERT_CLIENT_IDS is unset or blank (route not mounted)', () => {
    expect(parseBulkConfig({})).toBeNull();
    expect(parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: ' , ' })).toBeNull();
  });

  it('applies the defaults: role bridge, 1000 operations, 4 MB', () => {
    expect(parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'ct-bridge' })).toEqual({
      clientIds: ['ct-bridge'],
      role: 'bridge',
      maxOps: 1000,
      maxBytes: 4 * 1024 * 1024,
    });
  });

  it('reads a comma-separated client list and a role override', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge, other-bridge',
      BULK_UPSERT_ROLE: 'loader',
    });
    expect(cfg?.clientIds).toEqual(['ct-bridge', 'other-bridge']);
    expect(cfg?.role).toBe('loader');
  });

  it('caps BULK_UPSERT_MAX_OPS at the hard limit of 1000', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
      BULK_UPSERT_MAX_OPS: '5000',
    });
    expect(cfg?.maxOps).toBe(1000);
  });

  it('accepts byte sizes in kb and mb', () => {
    expect(
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'x', BULK_UPSERT_MAX_BYTES: '512kb' })?.maxBytes,
    ).toBe(524288);
    expect(
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'x', BULK_UPSERT_MAX_BYTES: '2mb' })?.maxBytes,
    ).toBe(2097152);
  });

  it('rejects a malformed or non-positive limit, naming the variable', () => {
    expect(() =>
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'x', BULK_UPSERT_MAX_OPS: '0' }),
    ).toThrow(/BULK_UPSERT_MAX_OPS/);
    expect(() =>
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'x', BULK_UPSERT_MAX_OPS: 'many' }),
    ).toThrow(/BULK_UPSERT_MAX_OPS/);
    expect(() =>
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'x', BULK_UPSERT_MAX_BYTES: 'big' }),
    ).toThrow(/BULK_UPSERT_MAX_BYTES/);
  });
});

describe('POST /api/v1/bulk/upsert', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  // A1-A5: who may call the route

  it('A1 rejects a request with no token with 401, even when isDev is true', async () => {
    const r = await post(h, batch('b-a1', [invoiceOp('inv:a1:1')]), { token: null });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A2 rejects an invalid token with 401', async () => {
    const r = await post(h, batch('b-a2', [invoiceOp('inv:a2:1')]), { token: 'token-garbage' });
    expect(r.status).toBe(401);
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A3 refuses the wrong client with 403 and writes one denied audit record', async () => {
    const r = await post(h, batch('b-a3', [invoiceOp('inv:a3:1')]), {
      token: 'token-other-client',
    });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
    expect(h.bulkSpy).not.toHaveBeenCalled();
    expect(h.auditStore.all()).toHaveLength(1);
    expect(h.auditStore.all()[0]!.detail.result).toBe('denied');
  });

  it('A4 refuses the right client without the role with 403', async () => {
    const r = await post(h, batch('b-a4', [invoiceOp('inv:a4:1')]), { token: 'token-no-role' });
    expect(r.status).toBe(403);
    expect(h.bulkSpy).not.toHaveBeenCalled();
    expect(h.auditStore.all()).toHaveLength(1);
  });

  it('A5 is not mounted when the configuration is unset (404)', async () => {
    expect(parseBulkConfig({})).toBeNull();
    const bare = express();
    const server = http.createServer(bare);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/bulk/upsert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer token-bridge' },
        body: JSON.stringify(batch('b-a5', [invoiceOp('inv:a5:1')])),
      });
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // A6: tenant comes from the token only

  it('A6 writes into the tenant of the token, and a tenantId in the body is refused', async () => {
    const ok = await post(h, batch('b-a6', [invoiceOp('inv:t:1')]));
    expect(ok.status).toBe(200);

    const inCt = await h.storage.getObject({ tenantId: 'ct' }, 'Invoice', 'inv:t:1');
    expect(inCt?._id).toBe('inv:t:1');
    expect(await h.storage.getObject({ tenantId: 'other' }, 'Invoice', 'inv:t:1')).toBeNull();

    const topLevel = await post(h, batch('b-a6b', [invoiceOp('inv:t:2')], { tenantId: 'other' }));
    expect(topLevel.status).toBe(400);
    expect(errorCodes(topLevel)).toContain('TENANT_IN_BODY');

    const inOp = await post(h, batch('b-a6c', [{ ...invoiceOp('inv:t:3'), tenantId: 'other' }]));
    expect(inOp.status).toBe(400);
    expect(errorCodes(inOp)).toContain('TENANT_IN_BODY');
  });

  // A7-A8: size limits, refused before storage

  it('A7 refuses 1,001 operations with 413 and never calls storage', async () => {
    const ops = Array.from({ length: 1001 }, (_, i) => invoiceOp(`inv:many:${i}`));
    const r = await post(h, batch('b-a7', ops));
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('BATCH_TOO_LARGE');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A8 refuses an oversized body with 413 and never calls storage', async () => {
    const big = batch('b-a8', [invoiceOp('inv:big:1', { note: 'x'.repeat(5 * 1024 * 1024) })]);
    const r = await post(h, big);
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('BATCH_TOO_LARGE');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  // A9-A12: validation

  it('A9 names the one bad row of 1,000 and writes none of them', async () => {
    const ops = Array.from({ length: 1000 }, (_, i) => invoiceOp(`inv:bulk:${i}`));
    ops[500] = invoiceOp('inv:bulk:500', { amountEur: 'oops' });
    const r = await post(h, batch('b-a9', ops));
    expect(r.status).toBe(400);
    expect(r.body.error.details.errors).toEqual([
      expect.objectContaining({ index: 500, code: 'INVALID_VALUE', field: 'amountEur' }),
    ]);
    expect(await h.storage.getObject(CTX, 'Invoice', 'inv:bulk:0')).toBeNull();
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A10 refuses unknown types, unknown and list properties, bad enums and scalars, and missing required values', async () => {
    const cases: { name: string; op: unknown; code: string }[] = [
      {
        name: 'unknown type',
        op: { op: 'upsertObject', type: 'Nope', id: 'x:1', properties: {} },
        code: 'TYPE_NOT_FOUND',
      },
      {
        name: 'unknown property',
        op: invoiceOp('inv:a10:1', { amountEur: 1, bogus: 2 }),
        code: 'UNKNOWN_PROPERTY',
      },
      {
        name: 'bad enum',
        op: invoiceOp('inv:a10:2', { amountEur: 1, status: 'MAYBE' }),
        code: 'INVALID_VALUE',
      },
      {
        name: 'wrong scalar type',
        op: invoiceOp('inv:a10:3', { amountEur: '10.5' }),
        code: 'INVALID_VALUE',
      },
      { name: 'missing required', op: invoiceOp('inv:a10:4', {}), code: 'REQUIRED' },
      {
        name: 'list field',
        op: invoiceOp('inv:a10:5', { amountEur: 1, lines: ['a'] }),
        code: 'UNSUPPORTED_TYPE',
      },
      {
        name: 'non-integer Int',
        op: invoiceOp('inv:a10:6', { amountEur: 1, count: 1.5 }),
        code: 'INVALID_VALUE',
      },
      {
        name: 'impossible Date',
        op: invoiceOp('inv:a10:7', { amountEur: 1, issuedOn: '2026-02-30' }),
        code: 'INVALID_VALUE',
      },
      {
        name: 'DateTime without offset',
        op: invoiceOp('inv:a10:8', { amountEur: 1, loadedAt: '2026-12-09T10:00:00' }),
        code: 'INVALID_VALUE',
      },
    ];
    for (const c of cases) {
      const r = await post(h, batch(`b-a10-${c.name.replace(/[^A-Za-z0-9]+/g, '-')}`, [c.op]));
      expect(r.status, c.name).toBe(400);
      expect(errorCodes(r), c.name).toContain(c.code);
    }
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A11 refuses system, primary, computed and link-id fields as mass assignment', async () => {
    const cases: { name: string; op: unknown }[] = [
      { name: '_id', op: invoiceOp('inv:a11:1', { amountEur: 1, _id: 'other' }) },
      { name: '_version', op: invoiceOp('inv:a11:2', { amountEur: 1, _version: 9 }) },
      { name: '_engineLinkId', op: invoiceOp('inv:a11:3', { amountEur: 1, _engineLinkId: 'x' }) },
      { name: 'object id', op: invoiceOp('inv:a11:4', { amountEur: 1, id: 'inv:a11:9' }) },
      { name: 'computed field', op: invoiceOp('inv:a11:5', { amountEur: 1, label: 'x' }) },
      {
        name: 'link id',
        op: linkOp('BilledBy', 'inv:a11:6', 'sup:a11:1', { properties: { id: 'lk:x' } }),
      },
    ];
    for (const c of cases) {
      const r = await post(h, batch(`b-a11-${c.name.replace(/[^A-Za-z0-9]+/g, '-')}`, [c.op]));
      expect(r.status, c.name).toBe(400);
      expect(errorCodes(r), c.name).toContain('PROTECTED_FIELD');
    }
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A12 refuses ids with bad characters or over 200 characters, and accepts exactly 200', async () => {
    const bad = ['bad id', "x'y", 'x#y', 'a'.repeat(201), '-leading'];
    for (const id of bad) {
      const r = await post(h, batch('b-a12', [invoiceOp(id)]));
      expect(r.status, id).toBe(400);
      expect(errorCodes(r), id).toContain('INVALID_ID');
    }
    const badBatch = await post(h, batch('bad batch id', [invoiceOp('inv:a12:ok')]));
    expect(badBatch.status).toBe(400);
    expect(errorCodes(badBatch)).toContain('INVALID_ID');

    const exactly200 = 'a'.repeat(200);
    const ok = await post(h, batch('b-a12-ok', [invoiceOp(exactly200)]));
    expect(ok.status).toBe(200);
  });

  // A13-A14: success and replay

  it('A13 writes one audit record per batch with counts and no sent values', async () => {
    const SECRET = 'SECRET-A13';
    const r = await post(
      h,
      batch('b-a13', [
        invoiceOp('inv:a13:1', { amountEur: 10.5, note: SECRET }),
        supplierOp('sup:a13:1'),
      ]),
    );
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      batchId: 'b-a13',
      objects: { created: 2, updated: 0, unchanged: 0 },
      links: { created: 0, updated: 0, unchanged: 0 },
      tuples: { minted: 0, failed: 0 },
    });

    const records = h.auditStore.all();
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.actor).toMatchObject({ type: 'connector', id: 'svc-ct-bridge', roles: ['bridge'] });
    expect(rec.operation).toMatchObject({
      type: 'action',
      actionType: 'bulk.upsert',
      actionId: 'b-a13',
    });
    expect(rec.detail.result).toBe('success');
    expect(rec.detail.bulk).toEqual({
      tenantId: 'ct',
      clientId: 'ct-bridge',
      batchId: 'b-a13',
      operationCount: 2,
      objects: { created: 2, updated: 0, unchanged: 0 },
      links: { created: 0, updated: 0, unchanged: 0 },
      objectTypes: ['Invoice', 'Supplier'],
      linkTypes: [],
      tuples: { minted: 0, failed: 0 },
    });
    expect(JSON.stringify(rec)).not.toContain(SECRET);
  });

  it('A14 replays an identical batch as unchanged and records a second audit record', async () => {
    const body = batch('b-a14', [invoiceOp('inv:a14:1')]);
    expect((await post(h, body)).status).toBe(200);

    const again = await post(h, body);
    expect(again.status).toBe(200);
    expect(again.body.data.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
    expect(h.auditStore.all()).toHaveLength(2);
  });

  // A15: relationship tuples

  it('A15 mints tuples only for created links of mapped types, in chunks of at most 100', async () => {
    const n = 150;
    const suppliers = Array.from({ length: n }, (_, i) => supplierOp(`sup:a15:${i}`));
    const invoices = Array.from({ length: n }, (_, i) => invoiceOp(`inv:a15:${i}`));
    expect((await post(h, batch('b-a15-nodes', [...suppliers, ...invoices]))).status).toBe(200);

    const links = Array.from({ length: n }, (_, i) =>
      linkOp('BilledBy', `inv:a15:${i}`, `sup:a15:${i}`),
    );
    const tagged = [linkOp('Tagged', 'inv:a15:0', 'sup:a15:0')];
    const first = await post(h, batch('b-a15-links', [...links, ...tagged]));
    expect(first.status).toBe(200);
    expect(first.body.data.links.created).toBe(n + 1);
    expect(first.body.data.tuples).toEqual({ minted: n, failed: 0 });

    // One call to the authorization service carrying the 150 created BilledBy tuples;
    // it reaches OpenFGA in chunks of at most 100. The Tagged link is not mapped.
    expect(h.tupleWriteSpy).toHaveBeenCalledTimes(1);
    const written = h.tupleWriteSpy.mock.calls[0]![0] as unknown[];
    expect(written).toHaveLength(n);
    expect(written[0]).toEqual({
      user: 'Supplier:sup:a15:0',
      relation: 'billed_by',
      object: 'Invoice:inv:a15:0',
    });
    expect(h.fgaWrites).toEqual([100, 50]);

    const second = await post(h, batch('b-a15-links', [...links, ...tagged]));
    expect(second.status).toBe(200);
    expect(second.body.data.tuples).toEqual({ minted: 0, failed: 0 });
    expect(h.tupleWriteSpy).toHaveBeenCalledTimes(1);
    expect(h.fgaWrites).toEqual([100, 50]);
  });

  it('A15b still returns 200 when the tuple writer throws, and counts the tuples as failed', async () => {
    const failing = await startHarness({
      authorizationService: {
        writeRelationships: async () => {
          throw new Error('openfga unreachable');
        },
      },
    });
    try {
      await post(failing, batch('b-a15b-nodes', [supplierOp('sup:b:1'), invoiceOp('inv:b:1')]));
      const r = await post(failing, batch('b-a15b', [linkOp('BilledBy', 'inv:b:1', 'sup:b:1')]));
      expect(r.status).toBe(200);
      expect(r.body.data.links.created).toBe(1);
      expect(r.body.data.tuples).toEqual({ minted: 0, failed: 1 });
      expect(failing.auditStore.all().at(-1)!.detail.bulk!.tuples).toEqual({
        minted: 0,
        failed: 1,
      });
    } finally {
      await failing.close();
    }
  });

  // A16: no values in errors

  it('A16 keeps sent values out of a 400 response', async () => {
    const r = await post(
      h,
      batch('b-a16', [invoiceOp('inv:a16:1', { amountEur: 1, status: 'SECRET-123' })]),
    );
    expect(r.status).toBe(400);
    expect(r.text).not.toContain('SECRET-123');
  });

  // Storage refusals and audit failures

  it('maps a storage refusal to its HTTP status and records an error audit entry', async () => {
    const r1 = await post(
      h,
      batch('b-ep-1', [linkOp('BilledBy', 'inv:missing:1', 'sup:missing:1')]),
    );
    expect(r1.status).toBe(400);
    expect(r1.body.error.code).toBe('LINK_ENDPOINT_NOT_FOUND');

    await post(
      h,
      batch('b-card-1', [supplierOp('sup:c:1'), supplierOp('sup:c:2'), invoiceOp('inv:c:1')]),
    );
    expect(
      (await post(h, batch('b-card-2', [linkOp('BilledBy', 'inv:c:1', 'sup:c:1')]))).status,
    ).toBe(200);
    const r2 = await post(h, batch('b-card-3', [linkOp('BilledBy', 'inv:c:1', 'sup:c:2')]));
    expect(r2.status).toBe(409);
    expect(r2.body.error.code).toBe('CARDINALITY_VIOLATION');

    const last = h.auditStore.all().at(-1)!;
    expect(last.detail.result).toBe('error');
    expect(last.detail.bulk!.errorCodes).toEqual(['CARDINALITY_VIOLATION']);
  });

  it('handles a storage error with operationIndex -1 (not attributable to a row) without crashing', async () => {
    const storage = new MemoryStorageProvider();
    await storage.applySchema(CTX, toOntologySchema(PARSED));
    vi.spyOn(storage, 'bulkMutate').mockRejectedValue(
      new OpenFoundryError({
        code: 'VALIDATION_ERROR',
        category: 'validation',
        message: 'Batch rejected by the database',
        details: { operationIndex: -1, code: 'VALIDATION_ERROR' },
      }),
    );
    const failing = await startHarness({ storage });
    try {
      const r = await post(failing, batch('b-minus1', [invoiceOp('inv:m:1')]));
      expect(r.status).toBe(400);
      expect(r.body.error.details).toEqual({ errorCount: 1, errors: [] });
    } finally {
      await failing.close();
    }
  });

  it('answers a non-platform storage error with a generic 500 that leaks nothing', async () => {
    const storage = new MemoryStorageProvider();
    await storage.applySchema(CTX, toOntologySchema(PARSED));
    vi.spyOn(storage, 'bulkMutate').mockRejectedValue(new Error('connect ECONNREFUSED SECRET-DB'));
    const failing = await startHarness({ storage });
    try {
      const r = await post(failing, batch('b-500', [invoiceOp('inv:500:1')]));
      expect(r.status).toBe(500);
      expect(r.body.error.code).toBe('INTERNAL_ERROR');
      expect(r.text).not.toContain('SECRET-DB');
    } finally {
      await failing.close();
    }
  });

  it('returns 500 AUDIT_WRITE_FAILED when the audit write fails after the batch commits', async () => {
    const failingAudit = {
      write: vi.fn(async () => {
        throw new Error('audit store down');
      }),
    };
    const failing = await startHarness({
      auditWriter: failingAudit as unknown as BulkDeps['auditWriter'],
    });
    try {
      const r = await post(failing, batch('b-audit', [invoiceOp('inv:audit:1')]));
      expect(r.status).toBe(500);
      expect(r.body.error.code).toBe('AUDIT_WRITE_FAILED');
      expect(r.body.error.retryable).toBe(true);
      // The batch committed before the audit write failed.
      expect(await failing.storage.getObject(CTX, 'Invoice', 'inv:audit:1')).not.toBeNull();
    } finally {
      await failing.close();
    }
  });
});
