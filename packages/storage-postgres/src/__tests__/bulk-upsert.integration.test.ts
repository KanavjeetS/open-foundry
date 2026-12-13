/**
 * Integration tests for the bulk upsert (atomic, full-state replace) on
 * PostgreSQL. The same contract as the memory provider's unit tests, plus the
 * Postgres-only behaviour: typed comparison, history, injection safety,
 * performance and concurrency.
 *
 * Requires a running PostgreSQL instance with Apache AGE. Set PG_TEST_URL or
 * these tests are skipped:
 *
 *   PG_TEST_URL=postgresql://postgres:postgres@localhost:5432/openfoundry_test
 *
 * The 10k-row benchmark (P5) runs only with BULK_BENCH=1.
 */

import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as spiExports from '@openfoundry/spi';
import type {
  BulkMutationRequest,
  BulkOperation,
  OntologySchema,
  RequestContext,
} from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';
import { mapBatchContention, mapStatementError } from '../bulk/bulk-upsert.js';
import { PgTransaction } from '../transactions/pg-transaction.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const describeWithPg = PG_TEST_URL ? describe : describe.skip;
const itBench = process.env['BULK_BENCH'] ? it : it.skip;

function parseUrl(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: parseInt(u.port || '5432', 10),
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

const tenantA: RequestContext = { tenantId: 'tenant-upsert-a', actorId: 'actor-a' };
const tenantB: RequestContext = { tenantId: 'tenant-upsert-b', actorId: 'actor-b' };

const schema: OntologySchema = {
  version: 1,
  objectTypes: [
    {
      name: 'Invoice',
      properties: [
        { name: 'amountEur', type: 'Float' },
        { name: 'quantity', type: 'Int' },
        { name: 'status', type: 'String' },
        { name: 'ontHash', type: 'String' },
        { name: 'loadedAt', type: 'DateTime' },
        { name: 'meta', type: 'JSON' },
      ],
    },
    { name: 'Supplier', properties: [{ name: 'name', type: 'String', required: true }] },
  ],
  linkTypes: [
    {
      name: 'BilledBy',
      fromType: 'Invoice',
      toType: 'Supplier',
      cardinality: 'MANY_TO_ONE',
      properties: [
        { name: 'id', type: 'ID', required: true },
        { name: 'note', type: 'String' },
      ],
    },
    {
      name: 'Tagged',
      fromType: 'Invoice',
      toType: 'Supplier',
      cardinality: 'MANY_TO_MANY',
      properties: [{ name: 'id', type: 'ID', required: true }],
    },
  ],
};

describeWithPg('bulk upsert (PostgreSQL integration)', () => {
  let provider: PostgresStorageProvider;
  let dataSchema: string;
  let seq = 0;
  let batchSeq = 0;

  const obj = (
    id: string,
    properties: Record<string, unknown>,
    objectType = 'Invoice',
  ): BulkOperation => ({ type: 'upsertObject', objectType, id, properties });
  const link = (
    linkType: string,
    fromId: string,
    toId: string,
    extra: { id?: string; properties?: Record<string, unknown> } = {},
  ): BulkOperation => ({ type: 'upsertLink', linkType, fromId, toId, ...extra });
  const batch = (
    operations: BulkOperation[],
    extra: Partial<BulkMutationRequest> = {},
  ): BulkMutationRequest => ({
    idempotencyKey: `pg-upsert-${++batchSeq}`,
    atomic: true,
    operations,
    ...extra,
  });
  const countRows = async (table: string, ctx: RequestContext = tenantA): Promise<number> => {
    const r = await provider.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${dataSchema}"."${table}" WHERE "_tenant_id" = $1`,
      [ctx.tenantId],
    );
    return r.rows[0]!.n;
  };
  const countInvoices = (ctx: RequestContext = tenantA) => countRows('invoice', ctx);

  beforeEach(async () => {
    dataSchema = `bulk_upsert_it_${process.pid}_${++seq}`;
    const u = parseUrl(PG_TEST_URL!);
    provider = new PostgresStorageProvider({ ...u, maxPoolSize: 4, dataSchema });
    await provider.pool.query(`CREATE SCHEMA "${dataSchema}"`);
    await provider.applySchema(tenantA, schema);
  });

  afterEach(async () => {
    try {
      await provider.pool.query(`DROP SCHEMA IF EXISTS "${dataSchema}" CASCADE`);
    } finally {
      await provider.close();
    }
  });

  // ─── Same contract as the memory provider (S1-S16) ───

  it('S1 keeps the caller id and creates the object at version 1', async () => {
    const result = await provider.bulkMutate(
      tenantA,
      batch([obj('inv:t:1', { amountEur: 10.5, status: 'open' })]),
    );
    const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
    expect(stored?._id).toBe('inv:t:1');
    expect(stored?._version).toBe(1);
    expect(stored?.amountEur).toBe(10.5);
    expect(result.upsert?.objects).toEqual({ created: 1, updated: 0, unchanged: 0 });
  });

  it('S2 a replayed batch is unchanged and writes no version', async () => {
    const ops = [obj('inv:t:1', { amountEur: 10.5, status: 'open' })];
    await provider.bulkMutate(tenantA, batch(ops));
    const replay = await provider.bulkMutate(tenantA, batch(ops));
    expect(replay.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
    expect(await countInvoices()).toBe(1);
    expect(await provider.getObjectAtVersion(tenantA, 'Invoice', 'inv:t:1', 2)).toBeNull();
  });

  it('S3 a changed property is a new version', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 10.5 })]));
    const result = await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 11 })]));
    expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
    const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
    expect(stored?._version).toBe(2);
    expect(stored?.amountEur).toBe(11);
  });

  it('S4 with compareProperty, a change to loadedAt alone is unchanged', async () => {
    const opts = { compareProperty: 'ontHash' };
    await provider.bulkMutate(
      tenantA,
      batch([obj('inv:t:1', { ontHash: 'h1', loadedAt: '2026-01-01T00:00:00Z' })], opts),
    );
    const result = await provider.bulkMutate(
      tenantA,
      batch([obj('inv:t:1', { ontHash: 'h1', loadedAt: '2026-02-01T00:00:00Z' })], opts),
    );
    expect(result.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
    const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
    expect(stored?._version).toBe(1);
    expect(new Date(stored!.loadedAt as string).toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('S5 a declared property missing from the batch reads back as null', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([obj('inv:t:1', { amountEur: 10.5, status: 'open' })]),
    );
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 12 })]));
    const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
    expect(stored?.status).toBeNull();
    expect(stored?.ontHash).toBeNull();
  });

  it('S6 a batch with one invalid operation writes none of its operations', async () => {
    const err = await provider
      .bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', { amountEur: 1 }),
          obj('inv:t:2', { amountEur: 2 }),
          obj('inv:t:3', { notDeclared: 3 }),
        ]),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'UNKNOWN_PROPERTY', details: { operationIndex: 2 } });
    expect(await countInvoices()).toBe(0);
  });

  it('S7 a duplicate key in one batch is a VALIDATION_ERROR and writes nothing', async () => {
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { amountEur: 1 }), obj('inv:t:1', { amountEur: 2 })]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await countInvoices()).toBe(0);
  });

  it('S8 a link upserted twice is one link, reported as created once', async () => {
    const ops = [
      obj('inv:t:1', {}),
      obj('sup:t:1', { name: 'Supplier A' }, 'Supplier'),
      link('BilledBy', 'inv:t:1', 'sup:t:1'),
    ];
    const first = await provider.bulkMutate(tenantA, batch(ops));
    const second = await provider.bulkMutate(tenantA, batch(ops));
    expect(first.upsert?.createdLinks).toHaveLength(1);
    expect(second.upsert?.createdLinks).toHaveLength(0);
    expect((await provider.getLinks(tenantA, 'sup:t:1', 'BilledBy', 'inbound')).items).toHaveLength(
      1,
    );
  });

  it('S9 a link may precede its endpoints in the batch', async () => {
    const result = await provider.bulkMutate(
      tenantA,
      batch([
        link('BilledBy', 'inv:t:1', 'sup:t:1'),
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:t:1', { name: 'A' }, 'Supplier'),
      ]),
    );
    expect(result.upsert?.links.created).toBe(1);
    expect(result.upsert?.objects.created).toBe(2);
  });

  it('S10 a link to a missing or soft-deleted endpoint fails the batch', async () => {
    const gone = await provider.createObject(tenantA, 'Supplier', { name: 'Gone' });
    await provider.deleteObject(tenantA, 'Supplier', gone._id, 'soft');
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { amountEur: 1 }), link('BilledBy', 'inv:t:1', gone._id)]),
      ),
    ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND', details: { operationIndex: 1 } });
    await expect(
      provider.bulkMutate(tenantA, batch([link('BilledBy', 'inv:t:1', 'sup:missing')])),
    ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND' });
    expect(await countInvoices()).toBe(0);
  });

  it('S11 a second target for a MANY_TO_ONE link fails the batch and writes nothing', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        link('BilledBy', 'inv:t:1', 'sup:a'),
      ]),
    );
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([obj('sup:b', { name: 'B' }, 'Supplier'), link('BilledBy', 'inv:t:1', 'sup:b')]),
      ),
    ).rejects.toMatchObject({ code: 'CARDINALITY_VIOLATION' });
    expect(await provider.getObject(tenantA, 'Supplier', 'sup:b')).toBeNull();
    const links = await provider.getLinks(tenantA, 'inv:t:1', 'BilledBy', 'outbound');
    expect(links.items.map((l) => l._toId)).toEqual(['sup:a']);
  });

  it("S12 tenant B's batch with the same id creates B's own row and never changes A's", async () => {
    await provider.bulkMutate(
      tenantA,
      batch([obj('inv:shared', { amountEur: 1, status: 'open' })]),
    );
    const result = await provider.bulkMutate(
      tenantB,
      batch([obj('inv:shared', { amountEur: 9, status: 'hacked' })]),
    );
    expect(result.upsert?.objects.created).toBe(1);
    const a = await provider.getObject(tenantA, 'Invoice', 'inv:shared');
    expect(a?.status).toBe('open');
    expect(a?._version).toBe(1);
    const b = await provider.getObject(tenantB, 'Invoice', 'inv:shared');
    expect(b?.status).toBe('hacked');
  });

  it('S13 upserts cannot be mixed with other operations, nor run without atomic', async () => {
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', { amountEur: 1 }),
          { type: 'createObject', objectType: 'Invoice', properties: { amountEur: 2 } },
        ]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      provider.bulkMutate(tenantA, {
        idempotencyKey: 'pg-upsert-not-atomic',
        operations: [obj('inv:t:1', { amountEur: 1 })],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await countInvoices()).toBe(0);
  });

  it('S14 a soft-deleted object is revived by an upsert, at the next version', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    await provider.deleteObject(tenantA, 'Invoice', 'inv:t:1', 'soft');
    const result = await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
    const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
    expect(stored?._version).toBe(3);
    expect(stored?._deletedAt).toBeUndefined();
  });

  it('S15 rejects undeclared and system properties, without echoing their values', async () => {
    const undeclared = await provider
      .bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1, notDeclared: 'SECRET-123' })]))
      .catch((e: unknown) => e);
    expect(undeclared).toMatchObject({ code: 'UNKNOWN_PROPERTY' });
    expect((undeclared as Error).message).not.toContain('SECRET-123');
    await expect(
      provider.bulkMutate(tenantA, batch([obj('inv:t:1', { _tenantId: tenantB.tenantId })])),
    ).rejects.toMatchObject({ code: 'PROTECTED_FIELD' });
    expect(await countInvoices()).toBe(0);
  });

  it('S16 the existing per-operation bulkMutate path is unchanged', async () => {
    const result = await provider.bulkMutate(tenantA, {
      idempotencyKey: 'pg-s16',
      operations: [
        { type: 'createObject', objectType: 'Invoice', properties: { amountEur: 1 } },
        { type: 'createObject', objectType: 'Invoice', properties: { amountEur: 2 } },
      ],
    });
    expect(result.accepted).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.upsert).toBeUndefined();
  });

  // ─── Postgres-only behaviour ───

  it('P1 the history holds one row per stored version, and none for an unchanged replay', async () => {
    const ops = [obj('inv:h:1', { amountEur: 1 })];
    await provider.bulkMutate(tenantA, batch(ops));
    await provider.bulkMutate(tenantA, batch([obj('inv:h:1', { amountEur: 2 })]));
    await provider.bulkMutate(tenantA, batch([obj('inv:h:1', { amountEur: 2 })]));
    await provider.bulkMutate(tenantA, batch([obj('inv:h:1', { amountEur: 3 })]));
    const r = await provider.pool.query<{ n: number; maxv: number }>(
      `SELECT count(*)::int AS n, max("_version")::int AS maxv FROM "${dataSchema}"."invoice_history"
        WHERE "_tenant_id" = $1 AND "_id" = $2`,
      [tenantA.tenantId, 'inv:h:1'],
    );
    expect(r.rows[0]!.maxv).toBe(3);
    expect(r.rows[0]!.n).toBe(3);
  });

  it('P2 the same instant written as another string, or JSON with keys in another order, is unchanged', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:e:1', { loadedAt: '2026-01-01T00:00:00Z', meta: { a: 1, b: { c: 2, d: 3 } } }),
      ]),
    );
    const result = await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:e:1', {
          loadedAt: '2026-01-01T01:00:00+01:00',
          meta: { b: { d: 3, c: 2 }, a: 1 },
        }),
      ]),
    );
    expect(result.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
    expect((await provider.getObject(tenantA, 'Invoice', 'inv:e:1'))?._version).toBe(1);
  });

  it('P3 an id that is SQL is stored as plain data', async () => {
    const hostile = "x'); DROP TABLE invoice;--";
    await provider.bulkMutate(
      tenantA,
      batch([obj(hostile, { amountEur: 1 }), obj('inv:ok', { amountEur: 2 })]),
    );
    expect((await provider.getObject(tenantA, 'Invoice', hostile))?._id).toBe(hostile);
    expect(await countInvoices()).toBe(2);
  });

  it('P3 a value that is SQL is stored as plain data, and a bad value never echoes into the error', async () => {
    const hostile = "x'); DROP TABLE invoice;--";
    await provider.bulkMutate(tenantA, batch([obj('inv:v:1', { status: hostile })]));
    expect((await provider.getObject(tenantA, 'Invoice', 'inv:v:1'))?.status).toBe(hostile);
    const err = await provider
      .bulkMutate(tenantA, batch([obj('inv:v:2', { quantity: 'SECRET-123' })]))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((err as Error).message).not.toContain('SECRET-123');
    expect(await countInvoices()).toBe(1);
  });

  it('P4 1,000 objects and 1,000 links each take under 5 s', async () => {
    await provider.bulkMutate(
      tenantA,
      batch(
        Array.from({ length: 10 }, (_, s) => obj(`sup:p4:${s}`, { name: `S${s}` }, 'Supplier')),
      ),
    );
    const objects = Array.from({ length: 1000 }, (_, i) =>
      obj(`inv:p4:${i}`, { amountEur: i, status: 'open' }),
    );
    let t0 = performance.now();
    const objResult = await provider.bulkMutate(tenantA, batch(objects));
    const objMs = performance.now() - t0;
    expect(objResult.upsert?.objects.created).toBe(1000);
    expect(objMs).toBeLessThan(5000);

    const links = Array.from({ length: 1000 }, (_, i) =>
      link('BilledBy', `inv:p4:${i}`, `sup:p4:${i % 10}`),
    );
    t0 = performance.now();
    const linkResult = await provider.bulkMutate(tenantA, batch(links));
    const linkMs = performance.now() - t0;
    expect(linkResult.upsert?.links.created).toBe(1000);
    expect(linkMs).toBeLessThan(5000);
  }, 60_000);

  itBench(
    'P5 10 x 1,000 objects and 12 x 1,000 links finish under 60 s',
    async () => {
      // Suppliers are setup, outside the timed section.
      await provider.bulkMutate(
        tenantA,
        batch(
          Array.from({ length: 12 }, (_, s) => obj(`sup:p5:${s}`, { name: `S${s}` }, 'Supplier')),
        ),
      );
      let rows = 0;
      const t0 = performance.now();
      for (let b = 0; b < 10; b++) {
        const ops = Array.from({ length: 1000 }, (_, k) =>
          obj(`inv:p5:${b * 1000 + k}`, { amountEur: k + b, status: 'open' }),
        );
        const r = await provider.bulkMutate(tenantA, batch(ops));
        rows += 1000;
        expect(r.failed).toBe(0);
      }
      for (let b = 0; b < 12; b++) {
        // Each link batch uses its own supplier, so no (invoice, supplier) pair repeats.
        const ops = Array.from({ length: 1000 }, (_, k) =>
          link('Tagged', `inv:p5:${(b * 1000 + k) % 10000}`, `sup:p5:${b}`),
        );
        const r = await provider.bulkMutate(tenantA, batch(ops));
        rows += 1000;
        expect(r.failed).toBe(0);
      }
      const seconds = (performance.now() - t0) / 1000;
      console.info(
        `[P5 bulk upsert bench] rows=${rows} wallSeconds=${seconds.toFixed(2)} rowsPerSecond=${Math.round(rows / seconds)}`,
      );
      expect(seconds).toBeLessThan(60);
    },
    300_000,
  );

  it('P6 two concurrent batches with overlapping keys both succeed', async () => {
    const keys = Array.from({ length: 300 }, (_, i) => `inv:p6:${i}`);
    const forward = keys.map((k, i) => obj(k, { amountEur: i }));
    const backward = [...forward].reverse().map((o) => ({ ...o, properties: { amountEur: 1000 } }));
    const [a, b] = await Promise.all([
      provider.bulkMutate(tenantA, batch(forward)),
      provider.bulkMutate(tenantA, batch(backward)),
    ]);
    for (const r of [a, b]) {
      const c = r.upsert!.objects;
      expect(c.created + c.updated + c.unchanged).toBe(300);
    }
    expect(await countInvoices()).toBe(300);
  });

  it('the link id column holds the link key (the caller id, or the derived key)', async () => {
    const result = await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:k:1', {}),
        obj('sup:k:1', { name: 'A' }, 'Supplier'),
        link('Tagged', 'inv:k:1', 'sup:k:1'),
        link('BilledBy', 'inv:k:1', 'sup:k:1', { id: 'billed-1', properties: { note: 'n' } }),
      ]),
    );
    const derived = result.upsert!.createdLinks.find((l) => l.linkType === 'Tagged')!.linkId;
    const r = await provider.pool.query<{ id: string; _id: string }>(
      `SELECT "id", "_id" FROM "${dataSchema}"."tagged" WHERE "_tenant_id" = $1`,
      [tenantA.tenantId],
    );
    expect(r.rows).toEqual([{ id: derived, _id: derived }]);
    const billed = await provider.pool.query<{ id: string }>(
      `SELECT "id" FROM "${dataSchema}"."billed_by" WHERE "_tenant_id" = $1`,
      [tenantA.tenantId],
    );
    expect(billed.rows).toEqual([{ id: 'billed-1' }]);
  });
});

// ─── Stage C review fixes (PostgreSQL) ───

describe('statement error mapping (bulk upsert)', () => {
  const mapped = (code: string, message = 'pg detail with a value 555-0100') =>
    mapStatementError({ code, message }, 'object') as {
      code: string;
      category: string;
      message: string;
      retryable: boolean;
    };

  it('maps a NOT NULL violation (23502) to VALIDATION_ERROR without the database text', () => {
    const m = mapped('23502', 'null value in column "name" violates not-null constraint');
    expect(m).toMatchObject({ code: 'VALIDATION_ERROR', category: 'validation' });
    expect(m.message).not.toContain('null value');
  });

  it.each(['55P03', '57014', '25P05'])(
    'maps SQLSTATE %s (lock or statement or transaction timeout) to a retryable BATCH_TIMEOUT',
    (code) => {
      const m = mapped(code);
      expect(m).toMatchObject({ code: 'BATCH_TIMEOUT', category: 'timeout', retryable: true });
      expect(m.message).not.toContain('555-0100');
    },
  );

  it('passes an error that is not a Postgres error through unchanged', () => {
    const plain = new Error('boom');
    expect(mapStatementError(plain, 'object')).toBe(plain);
  });

  // A deadlock or serialization failure that survives the reruns (pg-transaction.ts) is a batch that
  // ran out of time: retryable, and not an internal error.
  it.each(['40P01', '40001'])(
    'maps a contention failure that survived the reruns (SQLSTATE %s) to a retryable BATCH_TIMEOUT',
    (code) => {
      const m = mapBatchContention({ code, message: 'deadlock on key 555-0100' }) as {
        code: string;
        category: string;
        message: string;
        retryable: boolean;
      };
      expect(m).toMatchObject({ code: 'BATCH_TIMEOUT', category: 'timeout', retryable: true });
      expect(m.message).not.toContain('555-0100');
    },
  );

  it('passes other errors through the contention mapping unchanged', () => {
    const plain = { code: '23505', message: 'duplicate' };
    expect(mapBatchContention(plain)).toBe(plain);
    const noCode = new Error('boom');
    expect(mapBatchContention(noCode)).toBe(noCode);
  });
});

describeWithPg('bulk upsert: stage C fixes (PostgreSQL integration)', () => {
  let provider: PostgresStorageProvider;
  let dataSchema: string;
  let seq = 0;
  let batchSeq = 0;

  const obj = (
    id: string,
    properties: Record<string, unknown>,
    objectType = 'Invoice',
  ): BulkOperation => ({ type: 'upsertObject', objectType, id, properties });
  const link = (
    linkType: string,
    fromId: string,
    toId: string,
    extra: { id?: string; properties?: Record<string, unknown> } = {},
  ): BulkOperation => ({ type: 'upsertLink', linkType, fromId, toId, ...extra });
  const batch = (
    operations: BulkOperation[],
    extra: Partial<BulkMutationRequest> = {},
  ): BulkMutationRequest => ({
    idempotencyKey: `pg-upsert-c-${++batchSeq}`,
    atomic: true,
    operations,
    ...extra,
  });
  const countRows = async (table: string): Promise<number> => {
    const r = await provider.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${dataSchema}"."${table}" WHERE "_tenant_id" = $1`,
      [tenantA.tenantId],
    );
    return r.rows[0]!.n;
  };

  beforeEach(async () => {
    dataSchema = `bulk_upsert_c_${process.pid}_${++seq}`;
    const u = parseUrl(PG_TEST_URL!);
    provider = new PostgresStorageProvider({ ...u, maxPoolSize: 4, dataSchema });
    await provider.pool.query(`CREATE SCHEMA "${dataSchema}"`);
    await provider.applySchema(tenantA, schema);
  });

  afterEach(async () => {
    try {
      await provider.pool.query(`DROP SCHEMA IF EXISTS "${dataSchema}" CASCADE`);
    } finally {
      await provider.close();
    }
  });

  it('S-a refuses an upsert that omits a required property, with VALIDATION_ERROR and nothing written', async () => {
    await expect(
      provider.bulkMutate(tenantA, batch([obj('sup:r:1', {}, 'Supplier')])),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(await countRows('supplier')).toBe(0);
  });

  it('S-b with compareProperty set, every object must carry it (VALIDATION_ERROR)', async () => {
    await expect(
      provider.bulkMutate(
        tenantA,
        batch(
          [obj('inv:cp:1', { amountEur: 1, ontHash: 'h1' }), obj('inv:cp:2', { amountEur: 2 })],
          { compareProperty: 'ontHash' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await countRows('invoice')).toBe(0);
  });

  it('S-c two MANY_TO_ONE links from one source in one batch: CARDINALITY_VIOLATION, nothing written', async () => {
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:c:1', {}),
          obj('sup:c:1', { name: 'A' }, 'Supplier'),
          obj('sup:c:2', { name: 'B' }, 'Supplier'),
          link('BilledBy', 'inv:c:1', 'sup:c:1', { id: 'bb-c-1' }),
          link('BilledBy', 'inv:c:1', 'sup:c:2', { id: 'bb-c-2' }),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'CARDINALITY_VIOLATION' });
    expect(await countRows('invoice')).toBe(0);
    expect(await countRows('billed_by')).toBe(0);
  });

  it('S-d a soft-deleted link upserted again is revived: counted updated, reported as created', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:rv:1', {}),
        obj('sup:rv:1', { name: 'A' }, 'Supplier'),
        link('BilledBy', 'inv:rv:1', 'sup:rv:1', { id: 'bb-rv' }),
      ]),
    );
    await provider.deleteLink(tenantA, 'BilledBy', 'bb-rv');
    const again = await provider.bulkMutate(
      tenantA,
      batch([link('BilledBy', 'inv:rv:1', 'sup:rv:1', { id: 'bb-rv' })]),
    );
    expect(again.upsert!.links).toEqual({ created: 0, updated: 1, unchanged: 0 });
    expect(again.upsert!.createdLinks).toEqual([
      { linkType: 'BilledBy', linkId: 'bb-rv', fromId: 'inv:rv:1', toId: 'sup:rv:1' },
    ]);
  });

  it('S-e link counts with properties: unchanged on the same note, updated on a changed note', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:lp:1', {}),
        obj('sup:lp:1', { name: 'A' }, 'Supplier'),
        link('BilledBy', 'inv:lp:1', 'sup:lp:1', { id: 'bb-lp', properties: { note: 'n1' } }),
      ]),
    );
    const same = await provider.bulkMutate(
      tenantA,
      batch([
        link('BilledBy', 'inv:lp:1', 'sup:lp:1', { id: 'bb-lp', properties: { note: 'n1' } }),
      ]),
    );
    expect(same.upsert!.links).toEqual({ created: 0, updated: 0, unchanged: 1 });
    const changed = await provider.bulkMutate(
      tenantA,
      batch([
        link('BilledBy', 'inv:lp:1', 'sup:lp:1', { id: 'bb-lp', properties: { note: 'n2' } }),
      ]),
    );
    expect(changed.upsert!.links).toEqual({ created: 0, updated: 1, unchanged: 0 });
    expect(changed.upsert!.createdLinks).toEqual([]);
  });

  it('S-f a row locked by another transaction past lock_timeout is refused with a retryable BATCH_TIMEOUT', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:lk:1', { amountEur: 1 })]));
    const holder = await provider.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM "${dataSchema}"."invoice" WHERE "_tenant_id" = $1 AND "_id" = 'inv:lk:1' FOR UPDATE`,
        [tenantA.tenantId],
      );
      const err = await provider
        .bulkMutate(tenantA, batch([obj('inv:lk:1', { amountEur: 2 })]))
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'BATCH_TIMEOUT', category: 'timeout', retryable: true });
      expect(String((err as Error).message)).not.toContain('inv:lk:1');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }, 30_000);

  it('S-g two concurrent batches with overlapping keys in opposite order both succeed, with no deadlock retry', async () => {
    // Long enough that the two batches' row locks overlap; short batches finish first.
    const N = 600;
    const ids = Array.from({ length: N }, (_, i) => `inv:ord:${String(i).padStart(4, '0')}`);
    const begin = vi.spyOn(PgTransaction, 'begin');
    try {
      for (let round = 0; round < 3; round++) {
        begin.mockClear();
        const forward = ids.map((id) => obj(id, { amountEur: round }));
        const backward = [...ids].reverse().map((id) => obj(id, { amountEur: round + 0.5 }));
        const [a, b] = await Promise.all([
          provider.bulkMutate(tenantA, batch(forward)),
          provider.bulkMutate(tenantA, batch(backward)),
        ]);
        expect(
          a.upsert!.objects.created + a.upsert!.objects.updated + a.upsert!.objects.unchanged,
        ).toBe(N);
        expect(
          b.upsert!.objects.created + b.upsert!.objects.updated + b.upsert!.objects.unchanged,
        ).toBe(N);
        // One transaction per batch: a deadlock victim would be rerun, adding a begin.
        expect(begin).toHaveBeenCalledTimes(2);
      }
    } finally {
      begin.mockRestore();
    }
    expect(await countRows('invoice')).toBe(N);
  }, 60_000);
});

// Deletes and re-targets: the same cases as the memory provider's
// `bulk delete and re-target` block (D1-D11, R1-R6, C1-C2, K1), plus the
// Postgres-only R7 (concurrent re-targets) and R8 (1,000 deletes with cascades).
describeWithPg('bulk delete and re-target (PostgreSQL integration)', () => {
  let provider: PostgresStorageProvider;
  let dataSchema: string;
  let seq = 0;
  let batchSeq = 0;

  const delSchema: OntologySchema = {
    version: 3,
    objectTypes: [
      {
        name: 'Invoice',
        properties: [
          { name: 'amountEur', type: 'Float' },
          { name: 'status', type: 'String' },
        ],
      },
      { name: 'Supplier', properties: [{ name: 'name', type: 'String', required: true }] },
    ],
    linkTypes: [
      {
        name: 'BilledBy',
        fromType: 'Invoice',
        toType: 'Supplier',
        cardinality: 'MANY_TO_ONE',
        properties: [
          { name: 'id', type: 'ID', required: true },
          { name: 'note', type: 'String' },
        ],
      },
      {
        name: 'Tagged',
        fromType: 'Invoice',
        toType: 'Supplier',
        cardinality: 'MANY_TO_MANY',
        properties: [{ name: 'id', type: 'ID', required: true }],
      },
      {
        name: 'Disputes',
        fromType: 'Supplier',
        toType: 'Invoice',
        cardinality: 'MANY_TO_MANY',
        properties: [{ name: 'id', type: 'ID', required: true }],
      },
      {
        name: 'Settles',
        fromType: 'Invoice',
        toType: 'Supplier',
        cardinality: 'ONE_TO_ONE',
        properties: [{ name: 'id', type: 'ID', required: true }],
      },
    ],
  };

  const obj = (
    id: string,
    properties: Record<string, unknown>,
    objectType = 'Invoice',
  ): BulkOperation => ({ type: 'upsertObject', objectType, id, properties });
  const link = (
    linkType: string,
    fromId: string,
    toId: string,
    extra: { id?: string; replaceExisting?: boolean } = {},
  ): BulkOperation => ({ type: 'upsertLink', linkType, fromId, toId, ...extra });
  const delObj = (id: string, objectType = 'Invoice'): BulkOperation => ({
    type: 'deleteObject',
    objectType,
    id,
    mode: 'soft',
  });
  const delLink = (linkType: string, id: string): BulkOperation => ({
    type: 'deleteLink',
    linkType,
    id,
  });
  const batch = (
    operations: BulkOperation[],
    extra: Partial<BulkMutationRequest> = {},
  ): BulkMutationRequest => ({
    idempotencyKey: `pg-del-${++batchSeq}`,
    atomic: true,
    operations,
    ...extra,
  });
  const liveLinks = async (
    linkType: string,
    fromId: string,
    ctx: RequestContext = tenantA,
  ): Promise<Array<{ _id: string; _toId: string }>> =>
    (await provider.getLinks(ctx, fromId, linkType, 'outbound')).items as Array<{
      _id: string;
      _toId: string;
    }>;
  const countRows = async (table: string, ctx: RequestContext = tenantA): Promise<number> => {
    const r = await provider.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${dataSchema}"."${table}" WHERE "_tenant_id" = $1`,
      [ctx.tenantId],
    );
    return r.rows[0]!.n;
  };
  const historyRows = async (id: string): Promise<{ n: number; maxv: number }> => {
    const r = await provider.pool.query<{ n: number; maxv: number }>(
      `SELECT count(*)::int AS n, coalesce(max("_version"), 0)::int AS maxv
         FROM "${dataSchema}"."invoice_history" WHERE "_tenant_id" = $1 AND "_id" = $2`,
      [tenantA.tenantId, id],
    );
    return r.rows[0]!;
  };

  beforeEach(async () => {
    dataSchema = `bulk_del_${process.pid}_${++seq}`;
    const u = parseUrl(PG_TEST_URL!);
    provider = new PostgresStorageProvider({ ...u, maxPoolSize: 4, dataSchema });
    await provider.pool.query(`CREATE SCHEMA "${dataSchema}"`);
    await provider.applySchema(tenantA, delSchema);
  });

  afterEach(async () => {
    try {
      await provider.pool.query(`DROP SCHEMA IF EXISTS "${dataSchema}" CASCADE`);
    } finally {
      await provider.close();
    }
  });

  it('D1 deleting a live object soft-deletes it, bumps its version and writes one history row', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    const r = await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
    expect(r.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 0, deleted: 1 });
    expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).toBeNull();
    expect(await historyRows('inv:t:1')).toEqual({ n: 2, maxv: 2 });
  });

  it('D2 an absent id and an already deleted id are unchanged: no version, no history row', async () => {
    const absent = await provider.bulkMutate(tenantA, batch([delObj('inv:none')]));
    expect(absent.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
    const again = await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
    expect(again.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    expect(await historyRows('inv:t:1')).toEqual({ n: 2, maxv: 2 });
  });

  it('D3 a replayed delete batch is all unchanged', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    const ops = [delObj('inv:t:1')];
    await provider.bulkMutate(tenantA, batch(ops));
    const replay = await provider.bulkMutate(tenantA, batch(ops));
    expect(replay.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
  });

  it('D4 deleting an object cascades its live links in both directions; another tenant is untouched', async () => {
    const setup = [
      obj('inv:t:1', { amountEur: 1 }),
      obj('sup:a', { name: 'A' }, 'Supplier'),
      obj('sup:b', { name: 'B' }, 'Supplier'),
      link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1' }),
      link('Tagged', 'inv:t:1', 'sup:b', { id: 'tag-1' }),
      link('Disputes', 'sup:a', 'inv:t:1', { id: 'dis-1' }),
    ];
    await provider.bulkMutate(tenantA, batch(setup));
    await provider.bulkMutate(tenantB, batch(setup));
    const r = await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
    expect(r.upsert?.objects.deleted).toBe(1);
    expect(r.upsert?.linksCascaded).toBe(3);
    expect(r.upsert?.deletedLinks.map((l) => l.linkType).sort()).toEqual([
      'BilledBy',
      'Disputes',
      'Tagged',
    ]);
    expect(await liveLinks('BilledBy', 'inv:t:1')).toEqual([]);
    expect(await liveLinks('Tagged', 'inv:t:1')).toEqual([]);
    expect(await liveLinks('Disputes', 'sup:a')).toEqual([]);
    expect(await liveLinks('BilledBy', 'inv:t:1', tenantB)).toHaveLength(1);
  });

  it('D5 deleteLink by key soft-deletes the link; an absent key is unchanged', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }),
        link('BilledBy', 'inv:t:1', 'sup:a'),
      ]),
    );
    const derived = (await liveLinks('BilledBy', 'inv:t:1'))[0]!._id;
    const r = await provider.bulkMutate(
      tenantA,
      batch([delLink('Tagged', 'tag-1'), delLink('BilledBy', derived)]),
    );
    expect(r.upsert?.links.deleted).toBe(2);
    expect(await liveLinks('Tagged', 'inv:t:1')).toEqual([]);
    expect(await liveLinks('BilledBy', 'inv:t:1')).toEqual([]);
    const absent = await provider.bulkMutate(tenantA, batch([delLink('Tagged', 'no-such-link')]));
    expect(absent.upsert?.links).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
  });

  it('D6 an upsert and a delete of the same object in one batch: VALIDATION_ERROR, nothing written', async () => {
    await expect(
      provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 }), delObj('inv:t:1')])),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await countRows('invoice')).toBe(0);
  });

  it('D7 a link to an object deleted in the same batch: LINK_ENDPOINT_NOT_FOUND, the delete is rolled back', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([obj('inv:t:1', { amountEur: 1 }), obj('sup:a', { name: 'A' }, 'Supplier')]),
    );
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([delObj('inv:t:1'), link('BilledBy', 'inv:t:1', 'sup:a')]),
      ),
    ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND', details: { operationIndex: 1 } });
    expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).not.toBeNull();
  });

  it('D8 a failure after the deletes persists no delete, no cascade and no replace', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }),
      ]),
    );
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([delObj('inv:t:1'), link('BilledBy', 'inv:t:missing', 'sup:a')]),
      ),
    ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND' });
    expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).not.toBeNull();
    expect(await liveLinks('Tagged', 'inv:t:1')).toHaveLength(1);
  });

  it('D9 an upsert revives a soft-deleted object; its cascaded links stay deleted until upserted again', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }),
      ]),
    );
    await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
    const revived = await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 2 })]));
    expect(revived.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
    expect(await liveLinks('Tagged', 'inv:t:1')).toEqual([]);
    const relink = await provider.bulkMutate(
      tenantA,
      batch([link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' })]),
    );
    expect(relink.upsert?.links.updated).toBe(1);
    expect(await liveLinks('Tagged', 'inv:t:1')).toHaveLength(1);
  });

  it('D10 tenant B deleting an id that exists only in tenant A: unchanged, A intact, no ID_CONFLICT', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    const r = await provider.bulkMutate(tenantB, batch([delObj('inv:t:1')]));
    expect(r.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).not.toBeNull();
  });

  it('D11 a hard delete in an atomic batch, and a deleteLink outside one: VALIDATION_ERROR', async () => {
    await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([{ type: 'deleteObject', objectType: 'Invoice', id: 'inv:t:1', mode: 'hard' }]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      provider.bulkMutate(tenantA, {
        idempotencyKey: 'pg-non-atomic-link',
        operations: [delLink('Tagged', 'tag-1')],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).not.toBeNull();
  });

  it('C1/C2 a cascade over 10,000 links is refused whole with CASCADE_LIMIT_EXCEEDED; exactly 10,000 is accepted', async () => {
    const CHUNK = 2000;
    const TOTAL = 10_001;
    await provider.bulkMutate(tenantA, batch([obj('inv:cap:1', { amountEur: 1 })]));
    for (let start = 0; start < TOTAL; start += CHUNK) {
      const ops: BulkOperation[] = [];
      for (let i = start; i < Math.min(start + CHUNK, TOTAL); i++) {
        ops.push(obj(`sup:cap:${i}`, { name: `s${i}` }, 'Supplier'));
        ops.push(link('Tagged', 'inv:cap:1', `sup:cap:${i}`, { id: `tag-cap-${i}` }));
      }
      await provider.bulkMutate(tenantA, batch(ops));
    }

    await expect(provider.bulkMutate(tenantA, batch([delObj('inv:cap:1')]))).rejects.toMatchObject({
      code: 'CASCADE_LIMIT_EXCEEDED',
    });
    expect(await provider.getObject(tenantA, 'Invoice', 'inv:cap:1')).not.toBeNull();

    await provider.bulkMutate(tenantA, batch([delLink('Tagged', 'tag-cap-0')]));
    const ok = await provider.bulkMutate(tenantA, batch([delObj('inv:cap:1')]));
    expect(ok.upsert?.linksCascaded).toBe(10_000);
  }, 180_000);

  it('R1 a MANY_TO_ONE re-target with replaceExisting replaces the live link and creates the new one', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        obj('sup:b', { name: 'B' }, 'Supplier'),
        link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1' }),
      ]),
    );
    const r = await provider.bulkMutate(
      tenantA,
      batch([link('BilledBy', 'inv:t:1', 'sup:b', { id: 'bb-2', replaceExisting: true })]),
    );
    expect(r.upsert?.linksReplaced).toBe(1);
    expect(r.upsert?.links.created).toBe(1);
    expect((await liveLinks('BilledBy', 'inv:t:1')).map((l) => l._toId)).toEqual(['sup:b']);
  });

  it('R2 the same re-target without replaceExisting: CARDINALITY_VIOLATION, the old link intact', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        obj('sup:b', { name: 'B' }, 'Supplier'),
        link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1' }),
      ]),
    );
    await expect(
      provider.bulkMutate(tenantA, batch([link('BilledBy', 'inv:t:1', 'sup:b', { id: 'bb-2' })])),
    ).rejects.toMatchObject({ code: 'CARDINALITY_VIOLATION' });
    expect((await liveLinks('BilledBy', 'inv:t:1')).map((l) => l._toId)).toEqual(['sup:a']);
  });

  it('R3 replaceExisting on a ONE_TO_ONE or MANY_TO_MANY link type: VALIDATION_ERROR', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([obj('inv:t:1', { amountEur: 1 }), obj('sup:a', { name: 'A' }, 'Supplier')]),
    );
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([link('Settles', 'inv:t:1', 'sup:a', { id: 's-1', replaceExisting: true })]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([link('Tagged', 'inv:t:1', 'sup:a', { id: 't-1', replaceExisting: true })]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('R4 replaceExisting when the live link already has the same key: replaced 0, unchanged 1', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1' }),
      ]),
    );
    const r = await provider.bulkMutate(
      tenantA,
      batch([link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1', replaceExisting: true })]),
    );
    expect(r.upsert?.linksReplaced).toBe(0);
    expect(r.upsert?.links.unchanged).toBe(1);
  });

  it('R5 two re-targets of one from in a batch: VALIDATION_ERROR', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        obj('sup:b', { name: 'B' }, 'Supplier'),
      ]),
    );
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([
          link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1', replaceExisting: true }),
          link('BilledBy', 'inv:t:1', 'sup:b', { id: 'bb-2', replaceExisting: true }),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('R6 a replace followed by a later failure leaves the old link live', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:t:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        obj('sup:b', { name: 'B' }, 'Supplier'),
        link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1' }),
      ]),
    );
    await expect(
      provider.bulkMutate(
        tenantA,
        batch([
          link('BilledBy', 'inv:t:1', 'sup:b', { id: 'bb-2', replaceExisting: true }),
          link('Tagged', 'inv:t:missing', 'sup:a', { id: 'tag-x' }),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND' });
    expect((await liveLinks('BilledBy', 'inv:t:1')).map((l) => l._toId)).toEqual(['sup:a']);
  });

  it('R7 two concurrent re-targets of one from: never two live links; each result is success or CARDINALITY_VIOLATION', async () => {
    await provider.bulkMutate(
      tenantA,
      batch([
        obj('inv:r:1', { amountEur: 1 }),
        obj('sup:a', { name: 'A' }, 'Supplier'),
        obj('sup:b', { name: 'B' }, 'Supplier'),
        obj('sup:c', { name: 'C' }, 'Supplier'),
        link('BilledBy', 'inv:r:1', 'sup:a', { id: 'bb-0' }),
      ]),
    );
    const results = await Promise.allSettled([
      provider.bulkMutate(
        tenantA,
        batch([link('BilledBy', 'inv:r:1', 'sup:b', { id: 'bb-b', replaceExisting: true })]),
      ),
      provider.bulkMutate(
        tenantA,
        batch([link('BilledBy', 'inv:r:1', 'sup:c', { id: 'bb-c', replaceExisting: true })]),
      ),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { code?: string }).code).toBe('CARDINALITY_VIOLATION');
      }
    }
    expect(await liveLinks('BilledBy', 'inv:r:1')).toHaveLength(1);
  });

  it('R8 1,000 deletes with cascades each take under 5 s', async () => {
    const N = 1000;
    await provider.bulkMutate(tenantA, batch([obj('sup:shared', { name: 'S' }, 'Supplier')]));
    for (let start = 0; start < N; start += 500) {
      const ops: BulkOperation[] = [];
      for (let i = start; i < start + 500; i++) {
        ops.push(obj(`inv:p:${i}`, { amountEur: i }));
        ops.push(link('Tagged', `inv:p:${i}`, 'sup:shared', { id: `tag-p-${i}` }));
      }
      await provider.bulkMutate(tenantA, batch(ops));
    }
    const started = Date.now();
    const r = await provider.bulkMutate(
      tenantA,
      batch(Array.from({ length: N }, (_, i) => delObj(`inv:p:${i}`))),
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.upsert?.objects.deleted).toBe(N);
    expect(r.upsert?.linksCascaded).toBe(N);
  }, 120_000);

  it('K1 deriveLinkKey from spi equals the previous Postgres formula for a fixed vector', async () => {
    const spiDerive = (spiExports as unknown as Record<string, unknown>)['deriveLinkKey'] as
      ((linkType: string, fromId: string, toId: string) => string) | undefined;
    expect(typeof spiDerive).toBe('function');
    const expected = `lk:${createHash('sha256')
      .update('Tagged\u0000inv:k:1\u0000sup:k:1')
      .digest('hex')
      .slice(0, 32)}`;
    expect(spiDerive!('Tagged', 'inv:k:1', 'sup:k:1')).toBe(expected);
  });
});
