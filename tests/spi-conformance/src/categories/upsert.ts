import { describe, expect, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { it } from '../known-failures.js';
import type {
  BulkMutationRequest,
  BulkOperation,
  OntologySchema,
  RequestContext,
  StorageProvider,
} from '@openfoundry/spi';
import type { ProviderFactory } from '../suite.js';
import { tenantA, tenantB } from '../fixtures.js';

/** Bulk upsert (atomic, full-state replace): the contract both providers hold. */
const upsertSchema: OntologySchema = {
  version: 1,
  objectTypes: [
    {
      name: 'Invoice',
      properties: [
        { name: 'amountEur', type: 'Float' },
        { name: 'status', type: 'String' },
        { name: 'ontHash', type: 'String' },
        { name: 'loadedAt', type: 'String' },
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
  idempotencyKey: `conf-upsert-${++batchSeq}`,
  atomic: true,
  operations,
  ...extra,
});

export function registerUpsertTests(name: string, factory: ProviderFactory): void {
  describe(`[${name}] SPI Conformance: Upsert`, () => {
    let provider: StorageProvider;

    const countInvoices = async (ctx: RequestContext = tenantA): Promise<number> =>
      (
        await provider.queryObjects(
          ctx,
          'Invoice',
          { field: '_id', operator: 'neq', value: 'no-such-id' },
          { includeDeleted: true },
        )
      ).totalCount;

    beforeEach(async () => {
      provider = await factory();
      await provider.applySchema(tenantA, upsertSchema);
    });

    it('keeps the caller id and creates the object at version 1', async () => {
      const result = await provider.bulkMutate(
        tenantA,
        batch([obj('inv:c:1', { amountEur: 10.5, status: 'open' })]),
      );
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:c:1');
      expect(stored?._id).toBe('inv:c:1');
      expect(stored?._version).toBe(1);
      expect(stored?.amountEur).toBe(10.5);
      expect(result.upsert?.objects).toEqual({ created: 1, updated: 0, unchanged: 0 });
    });

    it('a replayed batch is unchanged and writes no version', async () => {
      const ops = [obj('inv:c:1', { amountEur: 10.5, status: 'open' })];
      await provider.bulkMutate(tenantA, batch(ops));
      const replay = await provider.bulkMutate(tenantA, batch(ops));
      expect(replay.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
      expect(await countInvoices()).toBe(1);
      expect(await provider.getObjectAtVersion(tenantA, 'Invoice', 'inv:c:1', 2)).toBeNull();
    });

    it('a changed property is a new version', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:c:1', { amountEur: 10.5 })]));
      const result = await provider.bulkMutate(tenantA, batch([obj('inv:c:1', { amountEur: 11 })]));
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:c:1');
      expect(stored?._version).toBe(2);
      expect(stored?.amountEur).toBe(11);
    });

    it('with compareProperty, a change to other properties alone is unchanged', async () => {
      const opts = { compareProperty: 'ontHash' };
      await provider.bulkMutate(
        tenantA,
        batch([obj('inv:c:1', { ontHash: 'h1', loadedAt: '2026-01-01' })], opts),
      );
      const result = await provider.bulkMutate(
        tenantA,
        batch([obj('inv:c:1', { ontHash: 'h1', loadedAt: '2026-02-01' })], opts),
      );
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:c:1');
      expect(stored?._version).toBe(1);
      expect(stored?.loadedAt).toBe('2026-01-01');
    });

    it('a declared property missing from the batch reads back as null', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([obj('inv:c:1', { amountEur: 10.5, status: 'open' })]),
      );
      await provider.bulkMutate(tenantA, batch([obj('inv:c:1', { amountEur: 12 })]));
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:c:1');
      expect(stored?.status).toBeNull();
      expect(stored?.ontHash).toBeNull();
    });

    it('a batch with one invalid operation writes none of its operations', async () => {
      const err = await provider
        .bulkMutate(
          tenantA,
          batch([
            obj('inv:c:1', { amountEur: 1 }),
            obj('inv:c:2', { amountEur: 2 }),
            obj('inv:c:3', { notDeclared: 3 }),
          ]),
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'UNKNOWN_PROPERTY' });
      expect(await countInvoices()).toBe(0);
      expect(await provider.getObject(tenantA, 'Invoice', 'inv:c:1')).toBeNull();
    });

    it('a duplicate key in one batch is a VALIDATION_ERROR and writes nothing', async () => {
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:c:1', { amountEur: 1 }), obj('inv:c:1', { amountEur: 2 })]),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countInvoices()).toBe(0);
    });

    it('a link upserted twice is one link, reported as created once', async () => {
      const ops = [
        obj('inv:c:1', {}),
        obj('sup:c:1', { name: 'Supplier A' }, 'Supplier'),
        link('BilledBy', 'inv:c:1', 'sup:c:1'),
      ];
      const first = await provider.bulkMutate(tenantA, batch(ops));
      const second = await provider.bulkMutate(tenantA, batch(ops));
      expect(first.upsert?.createdLinks).toHaveLength(1);
      expect(second.upsert?.createdLinks).toHaveLength(0);
      expect(second.upsert?.links).toEqual({ created: 0, updated: 0, unchanged: 1 });
      expect(
        (await provider.getLinks(tenantA, 'sup:c:1', 'BilledBy', 'inbound')).items,
      ).toHaveLength(1);
    });

    it('a link without a caller id is keyed lk: plus the first 32 hex of sha256(type NUL from NUL to)', async () => {
      const result = await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:c:1', {}),
          obj('sup:c:1', { name: 'A' }, 'Supplier'),
          link('Tagged', 'inv:c:1', 'sup:c:1'),
        ]),
      );
      const expected =
        'lk:' +
        createHash('sha256').update('Tagged\u0000inv:c:1\u0000sup:c:1').digest('hex').slice(0, 32);
      expect(result.upsert?.createdLinks[0]?.linkId).toBe(expected);
      const stored = await provider.getLink(tenantA, 'Tagged', expected);
      expect(stored?._fromId).toBe('inv:c:1');
      expect(stored?._toId).toBe('sup:c:1');
    });

    it('a caller link id with different endpoints is LINK_KEY_CONFLICT and writes nothing', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:c:1', {}),
          obj('sup:c:a', { name: 'A' }, 'Supplier'),
          obj('sup:c:b', { name: 'B' }, 'Supplier'),
          link('Tagged', 'inv:c:1', 'sup:c:a', { id: 'tag-1' }),
        ]),
      );
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:c:2', {}), link('Tagged', 'inv:c:2', 'sup:c:b', { id: 'tag-1' })]),
        ),
      ).rejects.toMatchObject({ code: 'LINK_KEY_CONFLICT' });
      expect(await countInvoices()).toBe(1);
    });

    it('a link may precede its endpoints in the batch', async () => {
      const result = await provider.bulkMutate(
        tenantA,
        batch([
          link('BilledBy', 'inv:c:1', 'sup:c:1'),
          obj('inv:c:1', { amountEur: 1 }),
          obj('sup:c:1', { name: 'A' }, 'Supplier'),
        ]),
      );
      expect(result.upsert?.links.created).toBe(1);
      expect(result.upsert?.objects.created).toBe(2);
    });

    it('a link to a missing or soft-deleted endpoint fails the batch', async () => {
      const gone = await provider.createObject(tenantA, 'Supplier', { name: 'Gone' });
      await provider.deleteObject(tenantA, 'Supplier', gone._id, 'soft');
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:c:1', { amountEur: 1 }), link('BilledBy', 'inv:c:1', gone._id)]),
        ),
      ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND' });
      await expect(
        provider.bulkMutate(tenantA, batch([link('BilledBy', 'inv:c:1', 'sup:c:missing')])),
      ).rejects.toMatchObject({ code: 'LINK_ENDPOINT_NOT_FOUND' });
      expect(await countInvoices()).toBe(0);
    });

    it('a second target for a MANY_TO_ONE link fails the batch and writes nothing', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:c:1', { amountEur: 1 }),
          obj('sup:c:a', { name: 'A' }, 'Supplier'),
          link('BilledBy', 'inv:c:1', 'sup:c:a'),
        ]),
      );
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([
            obj('sup:c:b', { name: 'B' }, 'Supplier'),
            link('BilledBy', 'inv:c:1', 'sup:c:b'),
          ]),
        ),
      ).rejects.toMatchObject({ code: 'CARDINALITY_VIOLATION' });
      expect(await provider.getObject(tenantA, 'Supplier', 'sup:c:b')).toBeNull();
      const links = await provider.getLinks(tenantA, 'inv:c:1', 'BilledBy', 'outbound');
      expect(links.items.map((l) => l._toId)).toEqual(['sup:c:a']);
    });

    it("tenant B's batch never changes tenant A's object", async () => {
      await provider.bulkMutate(
        tenantA,
        batch([obj('inv:shared', { amountEur: 1, status: 'open' })]),
      );
      // B's batch may be refused (memory keys carry no tenant) or stored under B's own row (Postgres).
      await provider
        .bulkMutate(tenantB, batch([obj('inv:shared', { amountEur: 9, status: 'hacked' })]))
        .catch(() => undefined);
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:shared');
      expect(stored?.status).toBe('open');
      expect(stored?._version).toBe(1);
      expect(stored?.amountEur).toBe(1);
    });

    it('upserts cannot be mixed with other operations, nor run without atomic', async () => {
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([
            obj('inv:c:1', { amountEur: 1 }),
            { type: 'createObject', objectType: 'Invoice', properties: { amountEur: 2 } },
          ]),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        provider.bulkMutate(tenantA, {
          idempotencyKey: 'conf-upsert-not-atomic',
          operations: [obj('inv:c:1', { amountEur: 1 })],
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countInvoices()).toBe(0);
    });

    it('a soft-deleted object is revived by an upsert, at the next version', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:c:1', { amountEur: 1 })]));
      await provider.deleteObject(tenantA, 'Invoice', 'inv:c:1', 'soft');
      const result = await provider.bulkMutate(tenantA, batch([obj('inv:c:1', { amountEur: 1 })]));
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:c:1');
      expect(stored?._version).toBe(3);
    });

    it('rejects undeclared and system properties', async () => {
      await expect(
        provider.bulkMutate(tenantA, batch([obj('inv:c:1', { notDeclared: 'x' })])),
      ).rejects.toMatchObject({ code: 'UNKNOWN_PROPERTY' });
      await expect(
        provider.bulkMutate(tenantA, batch([obj('inv:c:1', { _tenantId: tenantB.tenantId })])),
      ).rejects.toMatchObject({ code: 'PROTECTED_FIELD' });
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([link('Tagged', 'inv:c:1', 'sup:c:1', { properties: { id: 'x' } })]),
        ),
      ).rejects.toMatchObject({ code: 'PROTECTED_FIELD' });
      expect(await countInvoices()).toBe(0);
    });

    it('compareProperty must be declared on the object type', async () => {
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:c:1', { amountEur: 1 })], { compareProperty: 'nope' }),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countInvoices()).toBe(0);
    });
  });
}
