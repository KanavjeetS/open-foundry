/**
 * Integration tests: the storage schema version follows the schema.
 *
 * `applySchema(ctx, schema, { autoVersion: true })` chooses the version from
 * the checksum of the DDL the schema produces, under the migration lock: the
 * same DDL as the latest recorded version is no new version; any other DDL is
 * the next version. Without options the explicit `schema.version` is kept and
 * a checksum drift still refuses to start (both covered at the end).
 *
 * Requires PostgreSQL with Apache AGE. Set PG_TEST_URL or these tests are
 * skipped.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const describeWithPg = PG_TEST_URL ? describe : describe.skip;

const ctx: RequestContext = { tenantId: 'tenant-schema-version', actorId: 'test-actor' };
const AUTO = { autoVersion: true } as const;

const itemA = (): OntologySchema =>
  ({
    version: 1,
    objectTypes: [{ name: 'SvItem', properties: [{ name: 'name', type: 'String' }] }],
    linkTypes: [],
  }) as OntologySchema;

const itemB = (): OntologySchema =>
  ({
    version: 1,
    objectTypes: [
      {
        name: 'SvItem',
        properties: [
          { name: 'name', type: 'String' },
          { name: 'colour', type: 'String' },
        ],
      },
    ],
    linkTypes: [],
  }) as OntologySchema;

describeWithPg('schema version follows the schema (PostgreSQL integration)', () => {
  let provider: PostgresStorageProvider;
  let dataSchema: string;
  let seq = 0;

  function makeProvider(): PostgresStorageProvider {
    const u = new URL(PG_TEST_URL!);
    return new PostgresStorageProvider({
      host: u.hostname,
      port: parseInt(u.port || '5432', 10),
      database: u.pathname.replace(/^\//, ''),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      maxPoolSize: 4,
      dataSchema,
    });
  }

  async function ledger(): Promise<Array<{ version: number; checksum: string | null }>> {
    const r = await provider.pool.query<{ version: number; checksum: string | null }>(
      `SELECT version, checksum FROM "${dataSchema}"."_schema_migrations" ORDER BY version`,
    );
    return r.rows;
  }

  async function indexesOn(table: string): Promise<Array<{ name: string; unique: boolean }>> {
    const r = await provider.pool.query<{ name: string; unique: boolean }>(
      `SELECT i.relname AS name, x.indisunique AS unique
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_class t ON t.oid = x.indrelid
        WHERE t.relnamespace = to_regnamespace($1) AND t.relname = $2 AND NOT x.indisprimary`,
      [dataSchema, table],
    );
    return r.rows;
  }

  async function columns(table: string): Promise<string[]> {
    const r = await provider.pool.query<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
      [dataSchema, table],
    );
    return r.rows.map((x) => x.c);
  }

  beforeEach(async () => {
    dataSchema = `sv_${process.pid}_${++seq}`;
    provider = makeProvider();
    await provider.pool.query(`CREATE SCHEMA "${dataSchema}"`);
  });

  afterEach(async () => {
    try {
      await provider.pool.query(`DROP SCHEMA IF EXISTS "${dataSchema}" CASCADE`);
    } finally {
      await provider.close();
    }
  });

  it('V1: an empty ledger takes version 1 and one row', async () => {
    const r = await provider.applySchema(ctx, itemA(), AUTO);
    expect(r).toMatchObject({ success: true, fromVersion: 0, toVersion: 1 });
    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version).toBe(1);
    expect(rows[0]!.checksum).toMatch(/^[0-9a-f]{16}$/);
  });

  it('V2: the same schema from a new provider keeps version 1, adds no row, takes no migration lock', async () => {
    await provider.applySchema(ctx, itemA(), AUTO);
    await provider.close();
    provider = makeProvider();

    let lockConnects = 0;
    const pool = provider.pool as unknown as { connect: (...a: unknown[]) => unknown };
    const connect = pool.connect.bind(pool);
    pool.connect = (...a: unknown[]) => {
      if (a.length === 0) lockConnects++;
      return connect(...a);
    };

    const r = await provider.applySchema(ctx, itemA(), AUTO);
    expect(r).toMatchObject({ success: true, fromVersion: 1, toVersion: 1 });
    expect(lockConnects).toBe(0);
    expect(await ledger()).toHaveLength(1);
  });

  it('V3: an added property takes version 2, the column exists, and row (2, c2) is recorded', async () => {
    await provider.applySchema(ctx, itemA(), AUTO);
    const r = await provider.applySchema(ctx, itemB(), AUTO);
    expect(r).toMatchObject({ success: true, fromVersion: 1, toVersion: 2 });
    expect(await columns('sv_item')).toContain('colour');
    const rows = await ledger();
    expect(rows.map((x) => x.version)).toEqual([1, 2]);
    expect(rows[1]!.checksum).not.toBe(rows[0]!.checksum);
  });

  it('V4: a dropped @unique removes the uq_ index, keeps the idx_ index and the data', async () => {
    const withUnique = (unique: boolean): OntologySchema =>
      ({
        version: 1,
        objectTypes: [
          {
            name: 'SvItem',
            properties: [{ name: 'srcRecordId', type: 'String' }],
            indexes: [{ field: 'srcRecordId', indexType: 'BTREE', unique }],
          },
        ],
        linkTypes: [],
      }) as OntologySchema;

    await provider.applySchema(ctx, withUnique(true), AUTO);
    const created = await provider.createObject(ctx, 'SvItem', { srcRecordId: 'r-1' });
    expect((await indexesOn('sv_item')).map((i) => i.name)).toContain('uq_sv_item_src_record_id');

    const r = await provider.applySchema(ctx, withUnique(false), AUTO);
    expect(r.toVersion).toBe(2);

    const names = (await indexesOn('sv_item')).map((i) => i.name);
    expect(names).not.toContain('uq_sv_item_src_record_id');
    expect(names).toContain('idx_sv_item_src_record_id');
    // Relaxed: a second object with the same value is now accepted.
    await expect(
      provider.createObject(ctx, 'SvItem', { srcRecordId: 'r-1' }),
    ).resolves.toBeDefined();
    expect(await provider.getObject(ctx, 'SvItem', created._id)).toMatchObject({
      srcRecordId: 'r-1',
    });
  });

  it('V4b: only uq_ indexes of declared tables are dropped; other unique indexes stay', async () => {
    const withUnique = (unique: boolean): OntologySchema =>
      ({
        version: 1,
        objectTypes: [
          {
            name: 'SvItem',
            properties: [{ name: 'srcRecordId', type: 'String' }],
            indexes: [{ field: 'srcRecordId', indexType: 'BTREE', unique }],
          },
        ],
        linkTypes: [],
      }) as OntologySchema;

    await provider.applySchema(ctx, withUnique(true), AUTO);
    // A unique index this provider did not name: must survive a schema change.
    await provider.pool.query(
      `CREATE UNIQUE INDEX hand_made_unique ON "${dataSchema}"."sv_item" ("_id")`,
    );

    await provider.applySchema(ctx, withUnique(false), AUTO);
    const names = (await indexesOn('sv_item')).map((i) => i.name);
    expect(names).toContain('hand_made_unique');
    expect(names).not.toContain('uq_sv_item_src_record_id');
  });

  it('V5: a ledger written by v0.4.1-ct.2 (explicit version 1) is compatible: A stays at 1, B takes 2', async () => {
    // What the previous release wrote: explicit version 1 with the same checksum formula.
    await provider.applySchema(ctx, itemA());
    await provider.close();
    provider = makeProvider();

    const a = await provider.applySchema(ctx, itemA(), AUTO);
    expect(a.toVersion).toBe(1);
    expect(await ledger()).toHaveLength(1);

    const b = await provider.applySchema(ctx, itemB(), AUTO);
    expect(b.toVersion).toBe(2);
    expect(await ledger()).toHaveLength(2);
  });

  it('V6: reverting to an earlier schema takes a new version, and its checksum equals the first row', async () => {
    await provider.applySchema(ctx, itemA(), AUTO);
    await provider.applySchema(ctx, itemB(), AUTO);
    const back = await provider.applySchema(ctx, itemA(), AUTO);
    expect(back.toVersion).toBe(3);

    const rows = await ledger();
    expect(rows.map((x) => x.version)).toEqual([1, 2, 3]);
    expect(rows[2]!.checksum).toBe(rows[0]!.checksum);
  });

  it('V7: a latest row with a NULL checksum is not a match: the schema takes the next version', async () => {
    await provider.applySchema(ctx, itemA());
    await provider.pool.query(
      `UPDATE "${dataSchema}"."_schema_migrations" SET checksum = NULL WHERE version = 1`,
    );
    await provider.close();
    provider = makeProvider();

    const r = await provider.applySchema(ctx, itemA(), AUTO);
    expect(r.toVersion).toBe(2);
    const rows = await ledger();
    expect(rows.map((x) => x.version)).toEqual([1, 2]);
    expect(rows[1]!.checksum).toMatch(/^[0-9a-f]{16}$/);
  });

  it('V8: two providers applying the same new schema concurrently record one version and both return it', async () => {
    await provider.applySchema(ctx, itemA(), AUTO);
    const other = makeProvider();
    try {
      const [x, y] = await Promise.all([
        provider.applySchema(ctx, itemB(), AUTO),
        other.applySchema(ctx, itemB(), AUTO),
      ]);
      expect(x.toVersion).toBe(2);
      expect(y.toVersion).toBe(2);
      expect((await ledger()).map((r) => r.version)).toEqual([1, 2]);
    } finally {
      await other.close();
    }
  });

  it('V9: without options, a version already applied with another checksum still refuses to start', async () => {
    await provider.applySchema(ctx, itemA());
    await expect(provider.applySchema(ctx, itemB())).rejects.toThrow(
      /already applied but DDL checksum differs/,
    );
  });

  it('V10: getSchema returns the schema under the version the provider chose', async () => {
    await provider.applySchema(ctx, itemA(), AUTO);
    await provider.applySchema(ctx, itemB(), AUTO);
    const current = await provider.getSchema(ctx);
    expect(current.version).toBe(2);
    expect(current.objectTypes[0]!.properties.map((p) => p.name)).toContain('colour');
    const first = await provider.getSchema(ctx, 1);
    expect(first.objectTypes[0]!.properties.map((p) => p.name)).not.toContain('colour');
  });

  it('a schema applied with autoVersion keeps the objects written under the previous version', async () => {
    await provider.applySchema(ctx, itemA(), AUTO);
    const made = await provider.createObject(ctx, 'SvItem', { name: 'kept' });
    await provider.applySchema(ctx, itemB(), AUTO);
    const back = await provider.getObject(ctx, 'SvItem', made._id);
    expect(back).toMatchObject({ name: 'kept' });
    expect((back as Record<string, unknown>)['colour'] ?? null).toBeNull();
  });
});
