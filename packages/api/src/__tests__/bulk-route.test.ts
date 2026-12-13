/**
 * Tests for POST /api/v1/bulk/upsert (connector bulk loads).
 *
 * Mounted on a bare express app with a real MemoryStorageProvider, a fake
 * authenticator and a fake OpenFGA writer. The route parses its own body, so
 * no global JSON parser is involved (server.ts skips this path).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import type { Express, Request, Response } from 'express';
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
import {
  BULK_UPSERT_PATH,
  DeniedAuditThrottle,
  globalJsonBodyParser,
  isBulkUpsertPath,
  parseBulkConfig,
  mountBulkUpsertRoute,
} from '../rest/bulk-route.js';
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

const CONFIG: BulkRouteConfig = parseBulkConfig({
  BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
  BULK_UPSERT_TENANTS: 'ct',
  BULK_UPSERT_TYPES: 'Invoice,Supplier,BilledBy,Tagged',
  BULK_UPSERT_TUPLE_LINK_TYPES: 'BilledBy',
})!;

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
  cfg?: BulkRouteConfig;
  rateLimiter?: RateLimiter;
  linkTupleMap?: BulkDeps['linkTupleMap'];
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
  // As in server.ts: the global parser skips the bulk path, because the route is mounted.
  app.use(globalJsonBodyParser('1mb', { bulkRouteMounted: true }));
  mountBulkUpsertRoute(
    app,
    {
      storage,
      schema: PARSED,
      auditWriter,
      authorizationService,
      linkTupleMap: opts.linkTupleMap ?? LINK_TUPLE_MAP,
      rateLimiter: opts.rateLimiter ?? ALLOW_ALL,
    },
    { authenticator, isDev: true, cfg: opts.cfg ?? CONFIG },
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
  opts: { token?: string | null; raw?: string; path?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const token = opts.token === undefined ? 'token-bridge' : opts.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(`${h.url}${opts.path ?? '/api/v1/bulk/upsert'}`, {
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

/** A value of `levels` nested arrays around a string. */
function nestArrays(levels: number): unknown {
  let value: unknown = 'leaf';
  for (let i = 0; i < levels; i++) value = [value];
  return value;
}

// ─── Tests ───

describe('parseBulkConfig', () => {
  it('returns null when BULK_UPSERT_CLIENT_IDS is unset or blank (route not mounted)', () => {
    expect(parseBulkConfig({})).toBeNull();
    expect(parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: ' , ' })).toBeNull();
  });

  it('applies the defaults: role bridge, 1000 operations, 4 MB, no tuple link types', () => {
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
      }),
    ).toEqual({
      clientIds: ['ct-bridge'],
      tenants: ['ct'],
      types: ['Invoice'],
      tupleLinkTypes: [],
      role: 'bridge',
      maxOps: 1000,
      maxBytes: 4 * 1024 * 1024,
    });
  });

  it('is not mounted unless BULK_UPSERT_TENANTS and BULK_UPSERT_TYPES are both set', () => {
    expect(
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'ct-bridge', BULK_UPSERT_TYPES: 'Invoice' }),
    ).toBeNull();
    expect(
      parseBulkConfig({ BULK_UPSERT_CLIENT_IDS: 'ct-bridge', BULK_UPSERT_TENANTS: 'ct' }),
    ).toBeNull();
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: ' , ',
        BULK_UPSERT_TYPES: 'Invoice',
      }),
    ).toBeNull();
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: '',
      }),
    ).toBeNull();
  });

  it('trims each list, drops empty entries, and reads the tuple link types', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: ' ct-bridge ,, ',
      BULK_UPSERT_TENANTS: ' ct , ,other ',
      BULK_UPSERT_TYPES: 'Invoice, Supplier ,,BilledBy',
    });
    expect(cfg?.clientIds).toEqual(['ct-bridge']);
    expect(cfg?.tenants).toEqual(['ct', 'other']);
    expect(cfg?.types).toEqual(['Invoice', 'Supplier', 'BilledBy']);
    const tuples = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
      BULK_UPSERT_TENANTS: ' ct , ',
      BULK_UPSERT_TYPES: 'Invoice, Supplier ,,BilledBy',
      BULK_UPSERT_TUPLE_LINK_TYPES: ' BilledBy , ',
    });
    expect(tuples?.tupleLinkTypes).toEqual(['BilledBy']);
  });

  it('refuses relationship tuples when more than one bulk tenant is allowed', () => {
    expect(() =>
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct,other',
        BULK_UPSERT_TYPES: 'Invoice,Supplier,BilledBy',
        BULK_UPSERT_TUPLE_LINK_TYPES: 'BilledBy',
      }),
    ).toThrow(/BULK_UPSERT_TUPLE_LINK_TYPES/);
  });

  it('allows tuples with exactly one bulk tenant, and several tenants when no tuple types are set', () => {
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice,Supplier,BilledBy',
        BULK_UPSERT_TUPLE_LINK_TYPES: 'BilledBy',
      })?.tupleLinkTypes,
    ).toEqual(['BilledBy']);
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct,other',
        BULK_UPSERT_TYPES: 'Invoice',
      })?.tenants,
    ).toEqual(['ct', 'other']);
  });

  it('refuses a wildcard in any list, naming the variable and never its value', () => {
    for (const name of [
      'BULK_UPSERT_CLIENT_IDS',
      'BULK_UPSERT_TENANTS',
      'BULK_UPSERT_TYPES',
      'BULK_UPSERT_TUPLE_LINK_TYPES',
    ]) {
      const env: Record<string, string> = {
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
        [name]: '*',
      };
      expect(() => parseBulkConfig(env)).toThrow(name);
    }
  });

  it('reads a comma-separated client list and a role override', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge, other-bridge',
      BULK_UPSERT_TENANTS: 'ct',
      BULK_UPSERT_TYPES: 'Invoice',
      BULK_UPSERT_ROLE: 'loader',
    });
    expect(cfg?.clientIds).toEqual(['ct-bridge', 'other-bridge']);
    expect(cfg?.role).toBe('loader');
  });

  it('caps BULK_UPSERT_MAX_OPS at the hard limit of 1000', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
      BULK_UPSERT_TENANTS: 'ct',
      BULK_UPSERT_TYPES: 'Invoice',
      BULK_UPSERT_MAX_OPS: '5000',
    });
    expect(cfg?.maxOps).toBe(1000);
  });

  it('accepts byte sizes in kb and mb', () => {
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'x',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
        BULK_UPSERT_MAX_BYTES: '512kb',
      })?.maxBytes,
    ).toBe(524288);
    expect(
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'x',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
        BULK_UPSERT_MAX_BYTES: '2mb',
      })?.maxBytes,
    ).toBe(2097152);
  });

  it('rejects a malformed or non-positive limit, naming the variable', () => {
    expect(() =>
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'x',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
        BULK_UPSERT_MAX_OPS: '0',
      }),
    ).toThrow(/BULK_UPSERT_MAX_OPS/);
    expect(() =>
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'x',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
        BULK_UPSERT_MAX_OPS: 'many',
      }),
    ).toThrow(/BULK_UPSERT_MAX_OPS/);
    expect(() =>
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'x',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice',
        BULK_UPSERT_MAX_BYTES: 'big',
      }),
    ).toThrow(/BULK_UPSERT_MAX_BYTES/);
  });
});

describe('tuple link types inside the bulk allowlist', () => {
  it('refuses a tuple link type that is not in BULK_UPSERT_TYPES, naming the variable', () => {
    expect(() =>
      parseBulkConfig({
        BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
        BULK_UPSERT_TENANTS: 'ct',
        BULK_UPSERT_TYPES: 'Invoice,Supplier',
        BULK_UPSERT_TUPLE_LINK_TYPES: 'BilledBy',
      }),
    ).toThrow(/BULK_UPSERT_TUPLE_LINK_TYPES/);
  });

  function mountWith(cfg: BulkRouteConfig): void {
    mountBulkUpsertRoute(
      express(),
      {
        storage: new MemoryStorageProvider(),
        schema: PARSED,
        auditWriter: new AuditWriter(new MemoryAuditStore()),
        authorizationService: {
          writeRelationships: async () => ({ minted: 0, failed: 0 }),
        } as unknown as BulkDeps['authorizationService'],
        linkTupleMap: LINK_TUPLE_MAP,
        rateLimiter: ALLOW_ALL,
      },
      { authenticator, isDev: true, cfg },
    );
  }

  it('refuses to mount when a tuple link endpoint type is not in BULK_UPSERT_TYPES', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
      BULK_UPSERT_TENANTS: 'ct',
      BULK_UPSERT_TYPES: 'Invoice,BilledBy',
      BULK_UPSERT_TUPLE_LINK_TYPES: 'BilledBy',
    })!;
    expect(() => mountWith(cfg)).toThrow(/Supplier/);
  });

  it('mounts when every tuple link type and both of its endpoint types are allowed', () => {
    const cfg = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
      BULK_UPSERT_TENANTS: 'ct',
      BULK_UPSERT_TYPES: 'Invoice,Supplier,BilledBy',
      BULK_UPSERT_TUPLE_LINK_TYPES: 'BilledBy',
    })!;
    expect(() => mountWith(cfg)).not.toThrow();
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
    const r = await post(h, batch('b-a1', [invoiceOp('inv.a1.1')]), { token: null });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A2 rejects an invalid token with 401', async () => {
    const r = await post(h, batch('b-a2', [invoiceOp('inv.a2.1')]), { token: 'token-garbage' });
    expect(r.status).toBe(401);
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A3 refuses the wrong client with 403 and writes one denied audit record', async () => {
    const r = await post(h, batch('b-a3', [invoiceOp('inv.a3.1')]), {
      token: 'token-other-client',
    });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
    expect(h.bulkSpy).not.toHaveBeenCalled();
    expect(h.auditStore.all()).toHaveLength(1);
    expect(h.auditStore.all()[0]!.detail.result).toBe('denied');
  });

  it('A4 refuses the right client without the role with 403', async () => {
    const r = await post(h, batch('b-a4', [invoiceOp('inv.a4.1')]), { token: 'token-no-role' });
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
        body: JSON.stringify(batch('b-a5', [invoiceOp('inv.a5.1')])),
      });
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // A6: tenant comes from the token only

  it('A6 writes into the tenant of the token, and a tenantId in the body is refused', async () => {
    const ok = await post(h, batch('b-a6', [invoiceOp('inv.t.1')]));
    expect(ok.status).toBe(200);

    const inCt = await h.storage.getObject({ tenantId: 'ct' }, 'Invoice', 'inv.t.1');
    expect(inCt?._id).toBe('inv.t.1');
    expect(await h.storage.getObject({ tenantId: 'other' }, 'Invoice', 'inv.t.1')).toBeNull();

    const topLevel = await post(h, batch('b-a6b', [invoiceOp('inv.t.2')], { tenantId: 'other' }));
    expect(topLevel.status).toBe(400);
    expect(errorCodes(topLevel)).toContain('TENANT_IN_BODY');

    const inOp = await post(h, batch('b-a6c', [{ ...invoiceOp('inv.t.3'), tenantId: 'other' }]));
    expect(inOp.status).toBe(400);
    expect(errorCodes(inOp)).toContain('TENANT_IN_BODY');
  });

  // A7-A8: size limits, refused before storage

  it('A7 refuses 1,001 operations with 413 and never calls storage', async () => {
    const ops = Array.from({ length: 1001 }, (_, i) => invoiceOp(`inv.many.${i}`));
    const r = await post(h, batch('b-a7', ops));
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('BATCH_TOO_LARGE');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A8 refuses an oversized body with 413 and never calls storage', async () => {
    const big = batch('b-a8', [invoiceOp('inv.big.1', { note: 'x'.repeat(5 * 1024 * 1024) })]);
    const r = await post(h, big);
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('BATCH_TOO_LARGE');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  // A9-A12: validation

  it('A9 names the one bad row of 1,000 and writes none of them', async () => {
    const ops = Array.from({ length: 1000 }, (_, i) => invoiceOp(`inv.bulk.${i}`));
    ops[500] = invoiceOp('inv.bulk.500', { amountEur: 'oops' });
    const r = await post(h, batch('b-a9', ops));
    expect(r.status).toBe(400);
    expect(r.body.error.details.errors).toEqual([
      expect.objectContaining({ index: 500, code: 'INVALID_VALUE', field: 'amountEur' }),
    ]);
    expect(await h.storage.getObject(CTX, 'Invoice', 'inv.bulk.0')).toBeNull();
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A10 refuses unknown types, unknown and list properties, bad enums and scalars, and missing required values', async () => {
    const cases: { name: string; op: unknown; code: string }[] = [
      {
        name: 'unknown type',
        op: { op: 'upsertObject', type: 'Nope', id: 'x.1', properties: {} },
        code: 'TYPE_NOT_FOUND',
      },
      {
        name: 'unknown property',
        op: invoiceOp('inv.a10.1', { amountEur: 1, bogus: 2 }),
        code: 'UNKNOWN_PROPERTY',
      },
      {
        name: 'bad enum',
        op: invoiceOp('inv.a10.2', { amountEur: 1, status: 'MAYBE' }),
        code: 'INVALID_VALUE',
      },
      {
        name: 'wrong scalar type',
        op: invoiceOp('inv.a10.3', { amountEur: '10.5' }),
        code: 'INVALID_VALUE',
      },
      { name: 'missing required', op: invoiceOp('inv.a10.4', {}), code: 'REQUIRED' },
      {
        name: 'list field',
        op: invoiceOp('inv.a10.5', { amountEur: 1, lines: ['a'] }),
        code: 'UNSUPPORTED_TYPE',
      },
      {
        name: 'non-integer Int',
        op: invoiceOp('inv.a10.6', { amountEur: 1, count: 1.5 }),
        code: 'INVALID_VALUE',
      },
      {
        name: 'impossible Date',
        op: invoiceOp('inv.a10.7', { amountEur: 1, issuedOn: '2026-02-30' }),
        code: 'INVALID_VALUE',
      },
      {
        name: 'DateTime without offset',
        op: invoiceOp('inv.a10.8', { amountEur: 1, loadedAt: '2026-12-09T10:00:00' }),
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
      { name: '_id', op: invoiceOp('inv.a11.1', { amountEur: 1, _id: 'other' }) },
      { name: '_version', op: invoiceOp('inv.a11.2', { amountEur: 1, _version: 9 }) },
      { name: '_engineLinkId', op: invoiceOp('inv.a11.3', { amountEur: 1, _engineLinkId: 'x' }) },
      { name: 'object id', op: invoiceOp('inv.a11.4', { amountEur: 1, id: 'inv.a11.9' }) },
      { name: 'computed field', op: invoiceOp('inv.a11.5', { amountEur: 1, label: 'x' }) },
      {
        name: 'link id',
        op: linkOp('BilledBy', 'inv.a11.6', 'sup.a11.1', { properties: { id: 'lk.x' } }),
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
    const badBatch = await post(h, batch('bad batch id', [invoiceOp('inv.a12.ok')]));
    expect(badBatch.status).toBe(400);
    expect(errorCodes(badBatch)).toContain('INVALID_ID');

    const exactly200 = 'a'.repeat(200);
    const ok = await post(h, batch('b-a12-ok', [invoiceOp(exactly200)]));
    expect(ok.status).toBe(200);
  });

  // A12b-A12d: object ids are OpenFGA object ids, and OpenFGA refuses ':' and '#' in them.

  it('A12b refuses an object id with ":" with 400 and names the id field', async () => {
    const r = await post(h, batch('b-a12b-colon', [invoiceOp('inv:a12b:1')]));
    expect(r.status).toBe(400);
    expect(r.body.error.details.errors).toContainEqual(
      expect.objectContaining({ index: 0, code: 'INVALID_ID', field: 'id' }),
    );
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A12c refuses a link fromId or toId holding ":" or "#" with 400', async () => {
    const cases = [
      { name: 'from with ":"', op: linkOp('BilledBy', 'inv:a12c:1', 'sup.a12c.1'), field: 'from' },
      { name: 'to with ":"', op: linkOp('BilledBy', 'inv.a12c.1', 'sup:a12c:1'), field: 'to' },
      { name: 'from with "#"', op: linkOp('BilledBy', 'inv#a12c', 'sup.a12c.1'), field: 'from' },
      { name: 'to with "#"', op: linkOp('BilledBy', 'inv.a12c.1', 'sup#a12c'), field: 'to' },
    ];
    for (const [i, c] of cases.entries()) {
      const r = await post(h, batch(`b-a12c-${i}`, [c.op]));
      expect(r.status, c.name).toBe(400);
      expect(r.body.error.details.errors, c.name).toContainEqual(
        expect.objectContaining({ code: 'INVALID_ID', field: c.field }),
      );
    }
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A12d accepts dotted ids on objects and links', async () => {
    const r = await post(
      h,
      batch('b-a12d', [
        invoiceOp('inv.a12d.1'),
        supplierOp('sup.a12d.1'),
        linkOp('BilledBy', 'inv.a12d.1', 'sup.a12d.1', { id: 'lk.a12d.1' }),
      ]),
    );
    expect(r.status).toBe(200);
  });

  // A13-A14: success and replay

  it('A13 writes one audit record per batch with counts and no sent values', async () => {
    const SECRET = 'SECRET-A13';
    const r = await post(
      h,
      batch('b-a13', [
        invoiceOp('inv.a13.1', { amountEur: 10.5, note: SECRET }),
        supplierOp('sup.a13.1'),
      ]),
    );
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      batchId: 'b-a13',
      objects: { created: 2, updated: 0, unchanged: 0, deleted: 0 },
      links: { created: 0, updated: 0, unchanged: 0, deleted: 0, replaced: 0, cascaded: 0 },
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
      objects: { created: 2, updated: 0, unchanged: 0, deleted: 0 },
      links: { created: 0, updated: 0, unchanged: 0, deleted: 0, replaced: 0, cascaded: 0 },
      objectTypes: ['Invoice', 'Supplier'],
      linkTypes: [],
      operationKinds: {
        upsertObject: 2,
        upsertLink: 0,
        deleteObject: 0,
        deleteLink: 0,
        replaceExisting: 0,
      },
      tuples: { minted: 0, failed: 0 },
    });
    expect(JSON.stringify(rec)).not.toContain(SECRET);
  });

  it('A14 replays an identical batch as unchanged and records a second audit record', async () => {
    const body = batch('b-a14', [invoiceOp('inv.a14.1')]);
    expect((await post(h, body)).status).toBe(200);

    const again = await post(h, body);
    expect(again.status).toBe(200);
    expect(again.body.data.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    expect(h.auditStore.all()).toHaveLength(2);
  });

  // A15: relationship tuples

  it('A15 mints tuples only for created links of mapped types, in chunks of at most 100', async () => {
    const n = 150;
    const suppliers = Array.from({ length: n }, (_, i) => supplierOp(`sup.a15.${i}`));
    const invoices = Array.from({ length: n }, (_, i) => invoiceOp(`inv.a15.${i}`));
    expect((await post(h, batch('b-a15-nodes', [...suppliers, ...invoices]))).status).toBe(200);

    const links = Array.from({ length: n }, (_, i) =>
      linkOp('BilledBy', `inv.a15.${i}`, `sup.a15.${i}`),
    );
    const tagged = [linkOp('Tagged', 'inv.a15.0', 'sup.a15.0')];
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
      user: 'Supplier:sup.a15.0',
      relation: 'billed_by',
      object: 'Invoice:inv.a15.0',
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
      await post(failing, batch('b-a15b-nodes', [supplierOp('sup.b.1'), invoiceOp('inv.b.1')]));
      const r = await post(failing, batch('b-a15b', [linkOp('BilledBy', 'inv.b.1', 'sup.b.1')]));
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
      batch('b-a16', [invoiceOp('inv.a16.1', { amountEur: 1, status: 'SECRET-123' })]),
    );
    expect(r.status).toBe(400);
    expect(r.text).not.toContain('SECRET-123');
  });

  // Storage refusals and audit failures

  it('maps a storage refusal to its HTTP status and records an error audit entry', async () => {
    const r1 = await post(
      h,
      batch('b-ep-1', [linkOp('BilledBy', 'inv.missing.1', 'sup.missing.1')]),
    );
    expect(r1.status).toBe(400);
    expect(r1.body.error.code).toBe('LINK_ENDPOINT_NOT_FOUND');

    await post(
      h,
      batch('b-card-1', [supplierOp('sup.c.1'), supplierOp('sup.c.2'), invoiceOp('inv.c.1')]),
    );
    expect(
      (await post(h, batch('b-card-2', [linkOp('BilledBy', 'inv.c.1', 'sup.c.1')]))).status,
    ).toBe(200);
    const r2 = await post(h, batch('b-card-3', [linkOp('BilledBy', 'inv.c.1', 'sup.c.2')]));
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
      const r = await post(failing, batch('b-minus1', [invoiceOp('inv.m.1')]));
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
      const r = await post(failing, batch('b-500', [invoiceOp('inv.500.1')]));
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
      const r = await post(failing, batch('b-audit', [invoiceOp('inv.audit.1')]));
      expect(r.status).toBe(500);
      expect(r.body.error.code).toBe('AUDIT_WRITE_FAILED');
      expect(r.body.error.retryable).toBe(true);
      // The batch committed before the audit write failed.
      expect(await failing.storage.getObject(CTX, 'Invoice', 'inv.audit.1')).not.toBeNull();
    } finally {
      await failing.close();
    }
  });
});

// ─── Stage C review fixes ───

describe('POST /api/v1/bulk/upsert: stage C review fixes', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it('B1 refuses a token whose tenant is not in BULK_UPSERT_TENANTS with 403 and one denied audit record', async () => {
    const other = await startHarness({ cfg: { ...CONFIG, tenants: ['other'] } });
    try {
      const r = await post(other, batch('b-tenant', [invoiceOp('inv.t1.1')]));
      expect(r.status).toBe(403);
      expect(other.bulkSpy).not.toHaveBeenCalled();
      expect(other.auditStore.all()).toHaveLength(1);
      expect(other.auditStore.all()[0]!.detail.result).toBe('denied');
    } finally {
      await other.close();
    }
  });

  it('B2 refuses a batch that names a type outside BULK_UPSERT_TYPES with 400 TYPE_NOT_ALLOWED', async () => {
    // No tuple link types: with BilledBy listed, its Supplier endpoint would have to be allowed too.
    const narrow = await startHarness({
      cfg: { ...CONFIG, types: ['Invoice'], tupleLinkTypes: [] },
    });
    try {
      const r = await post(
        narrow,
        batch('b-type', [invoiceOp('inv.ty.1'), supplierOp('sup.ty.1')]),
      );
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('TYPE_NOT_ALLOWED');
      expect(errorCodes(r)).toEqual(['TYPE_NOT_ALLOWED']);
      expect(narrow.bulkSpy).not.toHaveBeenCalled();
    } finally {
      await narrow.close();
    }
  });

  it('B3 mints no tuple for a link type outside BULK_UPSERT_TUPLE_LINK_TYPES', async () => {
    const none = await startHarness({ cfg: { ...CONFIG, tupleLinkTypes: [] } });
    try {
      const r = await post(
        none,
        batch('b-notuple', [
          invoiceOp('inv.nt.1'),
          supplierOp('sup.nt.1'),
          linkOp('BilledBy', 'inv.nt.1', 'sup.nt.1'),
        ]),
      );
      expect(r.status).toBe(200);
      expect(r.body.data.tuples).toEqual({ minted: 0, failed: 0 });
      expect(none.tupleWriteSpy).not.toHaveBeenCalled();
    } finally {
      await none.close();
    }
  });

  it('B4 mints the tuple again for a soft-deleted link that the batch revives', async () => {
    const link = linkOp('BilledBy', 'inv.rv.1', 'sup.rv.1', { id: 'lk-rv-1' });
    await post(h, batch('b-rv-1', [invoiceOp('inv.rv.1'), supplierOp('sup.rv.1'), link]));
    await h.storage.deleteLink(CTX, 'BilledBy', 'lk-rv-1');
    const r = await post(h, batch('b-rv-2', [link]));
    expect(r.status).toBe(200);
    expect(r.body.data.links.updated).toBe(1);
    expect(r.body.data.tuples).toEqual({ minted: 1, failed: 0 });
  });

  it('B5 never mints a tuple whose subject is the OpenFGA user type', async () => {
    const userMap = await startHarness({
      cfg: { ...CONFIG, tupleLinkTypes: ['BilledBy'] },
      linkTupleMap: new Map([
        ['BilledBy', { relation: 'billed_by', fromType: 'Invoice', toType: 'user' }],
      ]),
    });
    try {
      const r = await post(
        userMap,
        batch('b-user', [
          invoiceOp('inv.us.1'),
          supplierOp('sup.us.1'),
          linkOp('BilledBy', 'inv.us.1', 'sup.us.1'),
        ]),
      );
      expect(r.status).toBe(200);
      expect(r.body.data.tuples).toEqual({ minted: 0, failed: 0 });
      expect(userMap.tupleWriteSpy).not.toHaveBeenCalled();
    } finally {
      await userMap.close();
    }
  });

  it('B6 gates the caller before the rate limiter: a refused caller gets 403 and is audited even when limited', async () => {
    const denyAll: RateLimiter = {
      check: () => ({ allowed: false, remaining: 0, resetAt: Date.now() + 60_000 }),
    };
    const limited = await startHarness({ rateLimiter: denyAll });
    try {
      const r = await post(limited, batch('b-rl', [invoiceOp('inv.rl.1')]), {
        token: 'token-other-client',
      });
      expect(r.status).toBe(403);
      expect(limited.auditStore.all()).toHaveLength(1);
      expect(limited.auditStore.all()[0]!.detail.result).toBe('denied');
    } finally {
      await limited.close();
    }
  });

  it('B6b rate-limits an allowed caller after the gate: 429 with no batch written and no audit record', async () => {
    const denyAll: RateLimiter = {
      check: () => ({ allowed: false, remaining: 0, resetAt: Date.now() + 60_000 }),
    };
    const limited = await startHarness({ rateLimiter: denyAll });
    try {
      const r = await post(limited, batch('b-rl2', [invoiceOp('inv.rl2.1')]));
      expect(r.status).toBe(429);
      expect(r.body.error.code).toBe('RATE_LIMITED');
      expect(limited.bulkSpy).not.toHaveBeenCalled();
      expect(limited.auditStore.all()).toHaveLength(0);
    } finally {
      await limited.close();
    }
  });

  it('B6c a caller with no token gets 401 before the rate limiter is consulted', async () => {
    const check = vi.fn(() => ({ allowed: false, remaining: 0, resetAt: Date.now() + 60_000 }));
    const limited = await startHarness({ rateLimiter: { check } });
    try {
      const r = await post(limited, batch('b-rl3', [invoiceOp('inv.rl3.1')]), { token: null });
      expect(r.status).toBe(401);
      expect(check).not.toHaveBeenCalled();
    } finally {
      await limited.close();
    }
  });

  it('B7 writes at most one denied audit record per principal per minute', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await post(h, batch(`b-dn-${i}`, [invoiceOp(`inv.dn.${i}`)]), {
        token: 'token-other-client',
      });
      expect(r.status).toBe(403);
    }
    expect(h.auditStore.all()).toHaveLength(1);
  });

  it('B8 bounds the denied-audit throttle, and a new minute admits the principal again', () => {
    const throttle = new DeniedAuditThrottle(2);
    expect(throttle.admit('p1', 0)).toBe(true);
    expect(throttle.admit('p1', 1_000)).toBe(false);
    expect(throttle.admit('p1', 61_000)).toBe(true);
    throttle.admit('p2', 61_000);
    throttle.admit('p3', 61_000);
    expect(throttle.size()).toBeLessThanOrEqual(2);
  });

  it('M3 refuses a JSON property nested 33 levels deep with 400 INVALID_VALUE, never a 500', async () => {
    const r = await post(
      h,
      batch('b-deep', [invoiceOp('inv.deep.1', { amountEur: 1, payload: nestArrays(33) })]),
    );
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.body.error.details.errors).toEqual([
      { index: 0, code: 'INVALID_VALUE', field: 'payload' },
    ]);
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('M3b accepts a JSON property nested exactly 32 levels deep', async () => {
    const r = await post(
      h,
      batch('b-deep32', [invoiceOp('inv.deep.32', { amountEur: 1, payload: nestArrays(32) })]),
    );
    expect(r.status).toBe(200);
    expect(r.body.data.objects.created).toBe(1);
  });

  it('M3c leaves a wide JSON array alone: depth is capped, length is not', async () => {
    const wide = Array.from({ length: 20_000 }, (_, i) => i);
    const r = await post(
      h,
      batch('b-wide', [invoiceOp('inv.wide.1', { amountEur: 1, payload: wide })]),
    );
    expect(r.status).toBe(200);
  });

  it('B9 with compareProperty set, requires a value for it on every object (REQUIRED)', async () => {
    const r = await post(
      h,
      batch('b-cp', [invoiceOp('inv.cp.1', { amountEur: 1 })], { compareProperty: 'ontHash' }),
    );
    expect(r.status).toBe(400);
    expect(r.body.error.details.errors).toEqual([
      expect.objectContaining({ index: 0, code: 'REQUIRED' }),
    ]);
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('B10 refuses U+0000 and lone surrogates in strings and JSON keys or values, with INVALID_VALUE', async () => {
    for (const s of ['a\u0000b', 'lone\ud800end', 'low\udc00']) {
      const r = await post(
        h,
        batch('b-bad', [invoiceOp('inv.bad.1', { amountEur: 1, ontHash: s })]),
      );
      expect(r.status).toBe(400);
      expect(errorCodes(r)).toEqual(['INVALID_VALUE']);
    }
    const inValue = await post(
      h,
      batch('b-badj', [invoiceOp('inv.bad.2', { amountEur: 1, payload: { k: ['x\u0000'] } })]),
    );
    expect(errorCodes(inValue)).toEqual(['INVALID_VALUE']);
    const inKey = await post(
      h,
      batch('b-badk', [invoiceOp('inv.bad.3', { amountEur: 1, payload: { ['k\u0000']: 1 } })]),
    );
    expect(errorCodes(inKey)).toEqual(['INVALID_VALUE']);
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('B11 caps the field name in a 400 entry at 100 characters', async () => {
    const r = await post(
      h,
      batch('b-long', [invoiceOp('inv.long.1', { amountEur: 1, ['p'.repeat(300)]: 1 })]),
    );
    expect(r.status).toBe(400);
    const field = (r.body.error.details.errors as { field?: string }[])[0]!.field!;
    expect(field.length).toBeLessThanOrEqual(100);
  });

  it('B12 lists at most 20 operation indexes from a storage refusal, and echoes no link key', async () => {
    h.bulkSpy.mockImplementationOnce(async () => {
      throw new OpenFoundryError({
        code: 'LINK_ENDPOINT_NOT_FOUND',
        category: 'validation',
        message: 'A link endpoint does not exist or is soft-deleted',
        details: { operationIndexes: Array.from({ length: 25 }, (_, i) => i) },
      });
    });
    const r = await post(h, batch('b-many', [invoiceOp('inv.many.1')]));
    expect(r.status).toBe(400);
    const errors = r.body.error.details.errors as { index: number; code: string }[];
    expect(errors).toHaveLength(20);
    expect(errors[0]).toEqual({ index: 0, code: 'LINK_ENDPOINT_NOT_FOUND' });
    expect(errors[19]).toEqual({ index: 19, code: 'LINK_ENDPOINT_NOT_FOUND' });
  });

  it('B13 answers a storage timeout with a retryable 503 BATCH_TIMEOUT and no storage text', async () => {
    h.bulkSpy.mockImplementationOnce(async () => {
      throw new OpenFoundryError({
        code: 'BATCH_TIMEOUT',
        category: 'timeout',
        message: 'canceling statement lk-secret due to lock timeout',
        retryable: true,
      });
    });
    const r = await post(h, batch('b-to', [invoiceOp('inv.to.1')]));
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('BATCH_TIMEOUT');
    expect(r.body.error.retryable).toBe(true);
    expect(r.text).not.toContain('lk-secret');
  });

  it('B14 puts a traceId in every error envelope', async () => {
    const r = await post(h, batch('b-trace', [invoiceOp('inv.tr.1', { amountEur: 'x' })]));
    expect(r.status).toBe(400);
    expect(typeof r.body.error.traceId).toBe('string');
    expect(r.body.error.traceId.length).toBeGreaterThan(0);
  });

  it('A5a is not mounted when the configuration is unset (404)', async () => {
    const bare = express();
    bare.use(globalJsonBodyParser());
    const server = http.createServer(bare);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/bulk/upsert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer token-bridge' },
        body: '{}',
      });
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('A5b a 2 MB body from a valid caller reaches the route, not the 1 MB global parser', async () => {
    const r = await post(
      h,
      batch('b-big', [invoiceOp('inv.big.1', { amountEur: 1, note: 'x'.repeat(2 * 1024 * 1024) })]),
    );
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(errorCodes(r)).toEqual(['VALUE_TOO_LARGE']);
  });

  it('A5c a case-variant path with a 2 MB body and no token is refused 401 before the body is parsed', async () => {
    const raw = JSON.stringify({
      batchId: 'b-pad',
      operations: [],
      pad: 'x'.repeat(2 * 1024 * 1024),
    });
    const r = await post(h, undefined, { token: null, raw, path: '/API/V1/BULK/UPSERT' });
    expect(r.status).toBe(401);
  });

  it('A5d a case-variant path with a body over the route limit is refused 413 by the route', async () => {
    const raw = JSON.stringify({
      batchId: 'b-huge',
      operations: [],
      pad: 'x'.repeat(5 * 1024 * 1024),
    });
    const r = await post(h, undefined, { raw, path: '/API/V1/BULK/UPSERT/' });
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('BATCH_TOO_LARGE');
  });

  // M4: the global parser skips only a POST to the bulk path, and only while the route is mounted

  /** A bare app with the given setup, on a free port. */
  async function serveBare(setup: (app: Express) => void): Promise<{ url: string; close: () => Promise<void> }> {
    const app = express();
    setup(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  const echoBody = (req: Request, res: Response): void => {
    res.json({ body: req.body === undefined ? null : req.body });
  };

  it('M4a parses the body of a PUT to the bulk path when the route is mounted (only POST is skipped)', async () => {
    const bare = await serveBare((app) => {
      app.use(globalJsonBodyParser('1mb', { bulkRouteMounted: true }));
      app.put(BULK_UPSERT_PATH, echoBody);
    });
    try {
      const res = await fetch(`${bare.url}${BULK_UPSERT_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      expect(await res.json()).toEqual({ body: { a: 1 } });
    } finally {
      await bare.close();
    }
  });

  it('M4b parses the body of a POST to the bulk path when the route is not mounted', async () => {
    const bare = await serveBare((app) => {
      app.use(globalJsonBodyParser());
      app.post(BULK_UPSERT_PATH, echoBody);
    });
    try {
      const res = await fetch(`${bare.url}${BULK_UPSERT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      expect(await res.json()).toEqual({ body: { a: 1 } });
    } finally {
      await bare.close();
    }
  });

  it('M4c leaves the body of a POST to the bulk path to the route when it is mounted', async () => {
    const bare = await serveBare((app) => {
      app.use(globalJsonBodyParser('1mb', { bulkRouteMounted: true }));
      app.post(BULK_UPSERT_PATH, echoBody);
    });
    try {
      const res = await fetch(`${bare.url}${BULK_UPSERT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      expect(await res.json()).toEqual({ body: null });
    } finally {
      await bare.close();
    }
  });

  it('M4d parses the body of a POST to another path when the route is mounted', async () => {
    const bare = await serveBare((app) => {
      app.use(globalJsonBodyParser('1mb', { bulkRouteMounted: true }));
      app.post('/api/v1/other', echoBody);
    });
    try {
      const res = await fetch(`${bare.url}/api/v1/other`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      expect(await res.json()).toEqual({ body: { a: 1 } });
    } finally {
      await bare.close();
    }
  });
});

// Deletes, deleteLink and replaceExisting on the same route (spec 4b.8, A20-A30).

// CONFIG lists BilledBy as a tuple link type, which makes Invoice and Supplier
// tuple endpoints: their deletes are refused (A25). These cases need no tuples.
const NO_TUPLE_CONFIG: BulkRouteConfig = parseBulkConfig({
  BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
  BULK_UPSERT_TENANTS: 'ct',
  BULK_UPSERT_TYPES: 'Invoice,Supplier,BilledBy,Tagged',
})!;

function deleteObjectOp(type: string, id: string, extra: Record<string, unknown> = {}) {
  return { op: 'deleteObject', type, id, ...extra };
}

function deleteLinkOp(linkType: string, ref: { id: string } | { from: string; to: string }) {
  return { op: 'deleteLink', linkType, ...ref };
}

describe('POST /api/v1/bulk/upsert: deletes and re-targets', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({ cfg: NO_TUPLE_CONFIG });
  });

  afterEach(async () => {
    await h.close();
  });

  it('A20 delete ops pass the gate only for the allowed client, tenant and role (403 otherwise, audited)', async () => {
    const body = batch('b-a20', [deleteObjectOp('Invoice', 'inv.a20.1')]);
    expect((await post(h, body, { token: 'token-other-client' })).status).toBe(403);
    expect((await post(h, body, { token: 'token-no-role' })).status).toBe(403);
    expect(h.bulkSpy).not.toHaveBeenCalled();
    // Both refused tokens name the same principal, so the second denial in the minute is throttled (B7).
    expect(h.auditStore.all().map((rec) => rec.detail.result)).toEqual(['denied']);
    expect((await post(h, body)).status).toBe(200);
  });

  it('A21 a delete of a type outside BULK_UPSERT_TYPES is TYPE_NOT_ALLOWED and storage is not called', async () => {
    const narrow = parseBulkConfig({
      BULK_UPSERT_CLIENT_IDS: 'ct-bridge',
      BULK_UPSERT_TENANTS: 'ct',
      BULK_UPSERT_TYPES: 'Invoice,BilledBy',
    })!;
    const scoped = await startHarness({ cfg: narrow });
    try {
      const obj = await post(scoped, batch('b-a21a', [deleteObjectOp('Supplier', 'sup.a21.1')]));
      expect(obj.status).toBe(400);
      expect(errorCodes(obj)).toContain('TYPE_NOT_ALLOWED');
      const link = await post(scoped, batch('b-a21b', [deleteLinkOp('Tagged', { id: 'tag-a21' })]));
      expect(link.status).toBe(400);
      expect(errorCodes(link)).toContain('TYPE_NOT_ALLOWED');
      expect(scoped.bulkSpy).not.toHaveBeenCalled();
    } finally {
      await scoped.close();
    }
  });

  it('A22 mode, properties or tenantId on a delete is refused with 400 (UNKNOWN_FIELD / TENANT_IN_BODY)', async () => {
    const mode = await post(
      h,
      batch('b-a22a', [deleteObjectOp('Invoice', 'inv.a22.1', { mode: 'hard' })]),
    );
    expect(mode.status).toBe(400);
    expect(errorCodes(mode)).toContain('UNKNOWN_FIELD');

    const props = await post(
      h,
      batch('b-a22b', [deleteObjectOp('Invoice', 'inv.a22.1', { properties: {} })]),
    );
    expect(props.status).toBe(400);
    expect(errorCodes(props)).toContain('UNKNOWN_FIELD');

    const tenant = await post(
      h,
      batch('b-a22c', [deleteObjectOp('Invoice', 'inv.a22.1', { tenantId: 'other' })]),
    );
    expect(tenant.status).toBe(400);
    expect(errorCodes(tenant)).toContain('TENANT_IN_BODY');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A23 deleteLink with both or neither of id and from/to is INVALID_OPERATION', async () => {
    const both = await post(
      h,
      batch('b-a23a', [
        { op: 'deleteLink', linkType: 'Tagged', id: 'tag-a23', from: 'inv.a23.1', to: 'sup.a23.1' },
      ]),
    );
    expect(both.status).toBe(400);
    expect(errorCodes(both)).toContain('INVALID_OPERATION');

    const neither = await post(h, batch('b-a23b', [{ op: 'deleteLink', linkType: 'Tagged' }]));
    expect(neither.status).toBe(400);
    expect(errorCodes(neither)).toContain('INVALID_OPERATION');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A24 replaceExisting that is not a boolean, or sits on a non-MANY_TO_ONE type, is INVALID_VALUE', async () => {
    const notBool = await post(
      h,
      batch('b-a24a', [linkOp('BilledBy', 'inv.a24.1', 'sup.a24.1', { replaceExisting: 'yes' })]),
    );
    expect(notBool.status).toBe(400);
    expect(notBool.body.error.details.errors).toEqual([
      expect.objectContaining({ code: 'INVALID_VALUE', field: 'replaceExisting' }),
    ]);

    const notOne = await post(
      h,
      batch('b-a24b', [linkOp('Tagged', 'inv.a24.1', 'sup.a24.1', { replaceExisting: true })]),
    );
    expect(notOne.status).toBe(400);
    expect(notOne.body.error.details.errors).toEqual([
      expect.objectContaining({ code: 'INVALID_VALUE', field: 'replaceExisting' }),
    ]);
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A25 with a tuple link type configured, a delete or re-target on it, and a delete of its endpoint type, are TYPE_NOT_ALLOWED', async () => {
    // CONFIG: BilledBy is the tuple link type; Invoice and Supplier are its endpoints.
    const tupled = await startHarness();
    try {
      const linkDelete = await post(
        tupled,
        batch('b-a25a', [deleteLinkOp('BilledBy', { id: 'bb-a25' })]),
      );
      expect(linkDelete.status).toBe(400);
      expect(errorCodes(linkDelete)).toContain('TYPE_NOT_ALLOWED');

      const retarget = await post(
        tupled,
        batch('b-a25b', [linkOp('BilledBy', 'inv.a25.1', 'sup.a25.1', { replaceExisting: true })]),
      );
      expect(retarget.status).toBe(400);
      expect(errorCodes(retarget)).toContain('TYPE_NOT_ALLOWED');

      const endpoint = await post(
        tupled,
        batch('b-a25c', [deleteObjectOp('Supplier', 'sup.a25.1')]),
      );
      expect(endpoint.status).toBe(400);
      expect(errorCodes(endpoint)).toContain('TYPE_NOT_ALLOWED');
      expect(tupled.bulkSpy).not.toHaveBeenCalled();
    } finally {
      await tupled.close();
    }
  });

  it('A26 a delete with a cascade writes one audit record with the new counts and no id or value', async () => {
    await post(
      h,
      batch('b-a26-setup', [
        invoiceOp('inv.secret-a26.1'),
        supplierOp('sup.a26.1'),
        linkOp('Tagged', 'inv.secret-a26.1', 'sup.a26.1'),
      ]),
    );
    const r = await post(h, batch('b-a26', [deleteObjectOp('Invoice', 'inv.secret-a26.1')]));
    expect(r.status).toBe(200);
    expect(r.body.data.objects).toEqual({ created: 0, updated: 0, unchanged: 0, deleted: 1 });
    expect(r.body.data.links).toEqual({
      created: 0,
      updated: 0,
      unchanged: 0,
      deleted: 0,
      replaced: 0,
      cascaded: 1,
    });
    expect(r.text).not.toContain('secret-a26');

    const rec = h.auditStore.all().at(-1)!;
    expect(rec.detail.result).toBe('success');
    expect(rec.detail.bulk).toMatchObject({
      batchId: 'b-a26',
      operationCount: 1,
      objectTypes: ['Invoice'],
      linkTypes: ['Tagged'],
      objects: { created: 0, updated: 0, unchanged: 0, deleted: 1 },
      links: { created: 0, updated: 0, unchanged: 0, deleted: 0, replaced: 0, cascaded: 1 },
      operationKinds: {
        upsertObject: 0,
        upsertLink: 0,
        deleteObject: 1,
        deleteLink: 0,
        replaceExisting: 0,
      },
    });
    expect(JSON.stringify(rec)).not.toContain('secret-a26');
  });

  it('A27 a replayed delete batch is 200 with every row unchanged, and writes a second audit record', async () => {
    await post(h, batch('b-a27-setup', [invoiceOp('inv.a27.1')]));
    const body = batch('b-a27', [deleteObjectOp('Invoice', 'inv.a27.1')]);
    expect((await post(h, body)).status).toBe(200);
    const again = await post(h, body);
    expect(again.status).toBe(200);
    expect(again.body.data.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    expect(h.auditStore.all().filter((rec) => rec.detail.bulk?.batchId === 'b-a27')).toHaveLength(
      2,
    );
  });

  it('A28 every response carries the new count keys as 0 when unused, and an upsert-only batch keeps its counts', async () => {
    const r = await post(h, batch('b-a28', [invoiceOp('inv.a28.1')]));
    expect(r.status).toBe(200);
    expect(r.body.data.objects).toEqual({ created: 1, updated: 0, unchanged: 0, deleted: 0 });
    expect(r.body.data.links).toEqual({
      created: 0,
      updated: 0,
      unchanged: 0,
      deleted: 0,
      replaced: 0,
      cascaded: 0,
    });
  });

  it('A29 1,001 operations including deletes are 413 and storage is not called', async () => {
    const ops = Array.from({ length: 1001 }, (_, i) =>
      i % 2 === 0 ? deleteObjectOp('Invoice', `inv.a29.${i}`) : invoiceOp(`inv.a29.${i}`),
    );
    const r = await post(h, batch('b-a29', ops));
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('BATCH_TOO_LARGE');
    expect(h.bulkSpy).not.toHaveBeenCalled();
  });

  it('A30 a cascade over 10,000 links is refused with 413 CASCADE_LIMIT_EXCEEDED and one error audit record', async () => {
    const storage = new MemoryStorageProvider();
    await storage.applySchema(CTX, toOntologySchema(PARSED));
    vi.spyOn(storage, 'bulkMutate').mockRejectedValue(
      new OpenFoundryError({
        code: 'CASCADE_LIMIT_EXCEEDED',
        category: 'validation',
        message: 'Batch refused: the cascade would delete more than 10000 links',
        details: { operationIndex: 0, code: 'CASCADE_LIMIT_EXCEEDED' },
      }),
    );
    const failing = await startHarness({ storage, cfg: NO_TUPLE_CONFIG });
    try {
      const r = await post(failing, batch('b-a30', [deleteObjectOp('Invoice', 'inv.a30.1')]));
      expect(r.status).toBe(413);
      expect(r.body.error.code).toBe('CASCADE_LIMIT_EXCEEDED');
      const last = failing.auditStore.all().at(-1)!;
      expect(last.detail.result).toBe('error');
      expect(last.detail.bulk!.errorCodes).toEqual(['CASCADE_LIMIT_EXCEEDED']);
    } finally {
      await failing.close();
    }
  });
});

describe('isBulkUpsertPath', () => {
  const at = (url: string): { url: string } => ({ url });

  it('matches the route path, ignoring case, trailing slashes and the query string', () => {
    for (const u of [
      '/api/v1/bulk/upsert',
      '/API/V1/BULK/UPSERT',
      '/api/v1/bulk/upsert/',
      '/api/v1/bulk/upsert///',
      '/api/v1/bulk/upsert?x=1',
      '/Api/V1/Bulk/Upsert/?a=b',
    ]) {
      expect(isBulkUpsertPath(at(u)), u).toBe(true);
    }
  });

  it('does not match a //-prefixed path or a near miss', () => {
    for (const u of [
      '//api/v1/bulk/upsert',
      '/api/v1/bulk/upserts',
      '/api/v1/bulk',
      '/api/v1/bulk/upsert/extra',
    ]) {
      expect(isBulkUpsertPath(at(u)), u).toBe(false);
    }
  });
});
