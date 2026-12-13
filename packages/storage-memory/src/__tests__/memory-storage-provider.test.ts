import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryStorageProvider } from '../memory-storage-provider.js';
import type {
  RequestContext,
  OntologySchema,
  FilterExpression,
  BulkMutationRequest,
  BulkOperation,
} from '@openfoundry/spi';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tenantA: RequestContext = { tenantId: 'tenant-a', actorId: 'actor-1' };
const tenantB: RequestContext = { tenantId: 'tenant-b', actorId: 'actor-2' };

const schema: OntologySchema = {
  version: 1,
  objectTypes: [
    {
      name: 'Patient',
      properties: [
        { name: 'name', type: 'string', required: true },
        { name: 'age', type: 'integer' },
        { name: 'status', type: 'string' },
      ],
    },
    {
      name: 'CareTeam',
      properties: [{ name: 'name', type: 'string', required: true }],
    },
    {
      name: 'Appointment',
      properties: [{ name: 'date', type: 'string' }],
    },
  ],
  linkTypes: [
    {
      name: 'AssignedTo',
      fromType: 'Patient',
      toType: 'CareTeam',
      cardinality: 'MANY_TO_MANY',
    },
    {
      name: 'PrimaryDoctor',
      fromType: 'Patient',
      toType: 'CareTeam',
      cardinality: 'ONE_TO_ONE',
    },
    {
      name: 'HasAppointment',
      fromType: 'Patient',
      toType: 'Appointment',
      cardinality: 'ONE_TO_MANY',
    },
  ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MemoryStorageProvider', () => {
  let provider: MemoryStorageProvider;

  beforeEach(async () => {
    provider = new MemoryStorageProvider();
    await provider.applySchema(tenantA, schema);
  });

  // ─── Capabilities & Health ───

  describe('capabilities', () => {
    it('returns correct capability flags', () => {
      const caps = provider.capabilities();
      expect(caps.supportsTransactions).toBe(true);
      expect(caps.supportsTemporalQueries).toBe(true);
      expect(caps.supportsGraphTraversal).toBe(true);
      expect(caps.supportsBulkMutations).toBe(true);
      expect(caps.supportsFullTextSearch).toBe(true);
      expect(caps.supportsGeoQueries).toBe(false);
    });

    it('reports healthy', async () => {
      const health = await provider.healthCheck();
      expect(health.healthy).toBe(true);
      expect(health.provider).toBe('memory');
    });
  });

  // ─── Schema ───

  describe('schema', () => {
    it('applies and retrieves schema', async () => {
      const result = await provider.applySchema(tenantA, schema);
      expect(result.success).toBe(true);
      expect(result.toVersion).toBe(1);

      const retrieved = await provider.getSchema(tenantA, 1);
      expect(retrieved.version).toBe(1);
      expect(retrieved.objectTypes).toHaveLength(3);
    });

    it('throws on missing schema version', async () => {
      await expect(provider.getSchema(tenantA, 99)).rejects.toThrow();
    });
  });

  // ─── Object CRUD ───

  describe('objects', () => {
    it('creates an object with system fields', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', {
        name: 'Alice',
        age: 30,
      });
      expect(obj._tenantId).toBe('tenant-a');
      expect(obj._type).toBe('Patient');
      expect(obj._id).toBeDefined();
      expect(obj._version).toBe(1);
      expect(obj._createdAt).toBeDefined();
      expect(obj._updatedAt).toBeDefined();
      expect(obj.name).toBe('Alice');
      expect(obj.age).toBe(30);
    });

    it('retrieves an object by type and id', async () => {
      const created = await provider.createObject(tenantA, 'Patient', { name: 'Bob' });
      const fetched = await provider.getObject(tenantA, 'Patient', created._id);
      expect(fetched).not.toBeNull();
      expect(fetched!._id).toBe(created._id);
      expect(fetched!.name).toBe('Bob');
    });

    it('returns null for non-existent object', async () => {
      const result = await provider.getObject(tenantA, 'Patient', 'nope');
      expect(result).toBeNull();
    });

    it('updates an object and increments version', async () => {
      const created = await provider.createObject(tenantA, 'Patient', { name: 'Charlie', age: 25 });
      const updated = await provider.updateObject(tenantA, 'Patient', created._id, { age: 26 });
      expect(updated._version).toBe(2);
      expect(updated.age).toBe(26);
      expect(updated.name).toBe('Charlie');
    });

    it('soft-deletes an object (excluded from getObject)', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Dana' });
      await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');
      const result = await provider.getObject(tenantA, 'Patient', obj._id);
      expect(result).toBeNull();
    });

    it('hard-deletes an object permanently', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Eve' });
      await provider.deleteObject(tenantA, 'Patient', obj._id, 'hard');
      const result = await provider.getObject(tenantA, 'Patient', obj._id);
      expect(result).toBeNull();
    });

    it('throws when updating a deleted object', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Frank' });
      await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');
      await expect(
        provider.updateObject(tenantA, 'Patient', obj._id, { name: 'Frank2' }),
      ).rejects.toThrow('deleted');
    });

    it('bumps version + updatedAt even for an empty-payload update (parity invariant)', async () => {
      const created = await provider.createObject(tenantA, 'Patient', { name: 'Gita' });
      const updated = await provider.updateObject(tenantA, 'Patient', created._id, {});
      expect(updated._version).toBe(2);
      expect(updated.name).toBe('Gita');
      // matches PostgresObjectStore.update which always bumps updated_at (rc.2 fix).
    });

    it('optimistic concurrency: stale expectedVersion is rejected with VERSION_CONFLICT', async () => {
      const created = await provider.createObject(tenantA, 'Patient', { name: 'Hugo', age: 1 });
      // succeeds at the current version (1) → now version 2
      await provider.updateObject(tenantA, 'Patient', created._id, { age: 2 }, 1);
      // a second writer holding the stale version 1 must be rejected
      await expect(
        provider.updateObject(tenantA, 'Patient', created._id, { age: 3 }, 1),
      ).rejects.toThrow(/version 2, expected 1|VERSION_CONFLICT/);
    });
  });

  // ─── Soft-delete semantics ───

  describe('soft-delete semantics', () => {
    it('excludes soft-deleted objects from queryObjects by default', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Ghost' });
      await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');

      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'name',
        operator: 'eq',
        value: 'Ghost',
      });
      expect(page.items).toHaveLength(0);
    });

    it('includes soft-deleted objects when includeDeleted is true', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Ghost2' });
      await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');

      const page = await provider.queryObjects(
        tenantA,
        'Patient',
        { field: 'name', operator: 'eq', value: 'Ghost2' },
        { includeDeleted: true },
      );
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!._deletedAt).toBeDefined();
    });
  });

  // ─── Filter expressions ───

  describe('filter expressions', () => {
    beforeEach(async () => {
      await provider.createObject(tenantA, 'Patient', { name: 'Alice', age: 30, status: 'active' });
      await provider.createObject(tenantA, 'Patient', { name: 'Bob', age: 25, status: 'active' });
      await provider.createObject(tenantA, 'Patient', { name: 'Charlie', age: 40, status: 'inactive' });
    });

    it('eq filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'name',
        operator: 'eq',
        value: 'Alice',
      });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.name).toBe('Alice');
    });

    it('neq filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'status',
        operator: 'neq',
        value: 'inactive',
      });
      expect(page.items).toHaveLength(2);
    });

    it('gt filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'age',
        operator: 'gt',
        value: 25,
      });
      expect(page.items).toHaveLength(2);
    });

    it('lt filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'age',
        operator: 'lt',
        value: 30,
      });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.name).toBe('Bob');
    });

    it('in filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'name',
        operator: 'in',
        value: ['Alice', 'Charlie'],
      });
      expect(page.items).toHaveLength(2);
    });

    it('contains filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'name',
        operator: 'contains',
        value: 'li',
      });
      expect(page.items).toHaveLength(2); // Alice, Charlie
    });

    it('gte filter (boundary inclusive)', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'age', operator: 'gte', value: 30,
      });
      expect(page.items.map(p => p.name).sort()).toEqual(['Alice', 'Charlie']); // 30 incl, 40
    });

    it('lte filter (boundary inclusive)', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'age', operator: 'lte', value: 30,
      });
      expect(page.items.map(p => p.name).sort()).toEqual(['Alice', 'Bob']); // 30 incl, 25
    });

    it('startsWith filter', async () => {
      const page = await provider.queryObjects(tenantA, 'Patient', {
        field: 'name', operator: 'startsWith', value: 'A',
      });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.name).toBe('Alice');
    });

    it('AND logical filter', async () => {
      const filter: FilterExpression = {
        and: [
          { field: 'status', operator: 'eq', value: 'active' },
          { field: 'age', operator: 'gt', value: 26 },
        ],
      };
      const page = await provider.queryObjects(tenantA, 'Patient', filter);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.name).toBe('Alice');
    });

    it('OR logical filter', async () => {
      const filter: FilterExpression = {
        or: [
          { field: 'name', operator: 'eq', value: 'Alice' },
          { field: 'name', operator: 'eq', value: 'Charlie' },
        ],
      };
      const page = await provider.queryObjects(tenantA, 'Patient', filter);
      expect(page.items).toHaveLength(2);
    });

    it('NOT logical filter', async () => {
      const filter: FilterExpression = {
        not: { field: 'status', operator: 'eq', value: 'active' },
      };
      const page = await provider.queryObjects(tenantA, 'Patient', filter);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.name).toBe('Charlie');
    });

    it('pagination with limit and offset', async () => {
      const page = await provider.queryObjects(
        tenantA,
        'Patient',
        { field: 'status', operator: 'eq', value: 'active' },
        { limit: 1, offset: 0 },
      );
      expect(page.items).toHaveLength(1);
      expect(page.totalCount).toBe(2);
      expect(page.hasNextPage).toBe(true);
    });

    it('sorting by field', async () => {
      const page = await provider.queryObjects(
        tenantA,
        'Patient',
        { field: 'age', operator: 'gt', value: 0 },
        { orderBy: [{ field: 'age', direction: 'desc' }] },
      );
      expect(page.items[0]!.name).toBe('Charlie');
      expect(page.items[1]!.name).toBe('Alice');
      expect(page.items[2]!.name).toBe('Bob');
    });
  });

  // ─── Links ───

  describe('links', () => {
    it('rejects a link ID already held by another tenant instead of overwriting it', async () => {
      const pa = await provider.createObject(tenantA, 'Patient', { name: 'A' });
      const ca = await provider.createObject(tenantA, 'CareTeam', { name: 'TA' });
      const pb = await provider.createObject(tenantB, 'Patient', { name: 'B' });
      const cb = await provider.createObject(tenantB, 'CareTeam', { name: 'TB' });
      const link = await provider.createLink(tenantA, 'AssignedTo', pa._id, ca._id, { _engineLinkId: 'same-id' });
      await provider.deleteLink(tenantA, 'AssignedTo', link._id);

      await expect(
        provider.createLink(tenantB, 'AssignedTo', pb._id, cb._id, { _engineLinkId: 'same-id' }),
      ).rejects.toThrow(/already exists/);
      const history = await provider.getLinks(tenantA, pa._id, 'AssignedTo', 'outbound', { includeDeleted: true });
      expect(history.items.map((l) => l._id)).toEqual(['same-id']);
    });

    it('creates and retrieves a link', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'Linked' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'TeamA' });
      const link = await provider.createLink(tenantA, 'AssignedTo', p._id, c._id, { note: 'primary' });

      expect(link._type).toBe('AssignedTo');
      expect(link._fromId).toBe(p._id);
      expect(link._toId).toBe(c._id);
      expect(link.note).toBe('primary');

      const fetched = await provider.getLink(tenantA, 'AssignedTo', link._id);
      expect(fetched).not.toBeNull();
      expect(fetched!._id).toBe(link._id);
    });

    it('updates a link', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'P' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'C' });
      const link = await provider.createLink(tenantA, 'AssignedTo', p._id, c._id, { note: 'old' });

      const updated = await provider.updateLink(tenantA, 'AssignedTo', link._id, { note: 'new' });
      expect(updated.note).toBe('new');
      expect(updated._version).toBe(2);
    });

    it('deletes a link', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'P2' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'C2' });
      const link = await provider.createLink(tenantA, 'AssignedTo', p._id, c._id);

      await provider.deleteLink(tenantA, 'AssignedTo', link._id);
      const fetched = await provider.getLink(tenantA, 'AssignedTo', link._id);
      expect(fetched).toBeNull();
    });

    it('getLinks returns outbound links for an object', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'Multi' });
      const c1 = await provider.createObject(tenantA, 'CareTeam', { name: 'T1' });
      const c2 = await provider.createObject(tenantA, 'CareTeam', { name: 'T2' });
      await provider.createLink(tenantA, 'AssignedTo', p._id, c1._id);
      await provider.createLink(tenantA, 'AssignedTo', p._id, c2._id);

      const page = await provider.getLinks(tenantA, p._id, 'AssignedTo', 'outbound');
      expect(page.items).toHaveLength(2);
      expect(page.totalCount).toBe(2);
    });

    it('getLinks returns inbound links for an object', async () => {
      const p1 = await provider.createObject(tenantA, 'Patient', { name: 'P1' });
      const p2 = await provider.createObject(tenantA, 'Patient', { name: 'P2' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'Team' });
      await provider.createLink(tenantA, 'AssignedTo', p1._id, c._id);
      await provider.createLink(tenantA, 'AssignedTo', p2._id, c._id);

      const page = await provider.getLinks(tenantA, c._id, 'AssignedTo', 'inbound');
      expect(page.items).toHaveLength(2);
    });
  });

  // ─── Link cardinality enforcement ───

  describe('link cardinality', () => {
    it('ONE_TO_ONE prevents duplicate outbound', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'P' });
      const c1 = await provider.createObject(tenantA, 'CareTeam', { name: 'C1' });
      const c2 = await provider.createObject(tenantA, 'CareTeam', { name: 'C2' });

      await provider.createLink(tenantA, 'PrimaryDoctor', p._id, c1._id);
      await expect(
        provider.createLink(tenantA, 'PrimaryDoctor', p._id, c2._id),
      ).rejects.toThrow('Cardinality violation');
    });

    it('ONE_TO_ONE prevents duplicate inbound', async () => {
      const p1 = await provider.createObject(tenantA, 'Patient', { name: 'P1' });
      const p2 = await provider.createObject(tenantA, 'Patient', { name: 'P2' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'C' });

      await provider.createLink(tenantA, 'PrimaryDoctor', p1._id, c._id);
      await expect(
        provider.createLink(tenantA, 'PrimaryDoctor', p2._id, c._id),
      ).rejects.toThrow('Cardinality violation');
    });

    it('ONE_TO_MANY allows multiple outbound but prevents duplicate inbound', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'P' });
      const a1 = await provider.createObject(tenantA, 'Appointment', { date: '2024-01-01' });
      const a2 = await provider.createObject(tenantA, 'Appointment', { date: '2024-02-01' });

      // Multiple outbound from same patient: OK (one-to-MANY)
      await provider.createLink(tenantA, 'HasAppointment', p._id, a1._id);
      await provider.createLink(tenantA, 'HasAppointment', p._id, a2._id);

      // But same appointment can't belong to multiple patients (ONE-to-many)
      const p2 = await provider.createObject(tenantA, 'Patient', { name: 'P2' });
      await expect(
        provider.createLink(tenantA, 'HasAppointment', p2._id, a1._id),
      ).rejects.toThrow('Cardinality violation');
    });

    it('MANY_TO_MANY allows any combination', async () => {
      const p1 = await provider.createObject(tenantA, 'Patient', { name: 'P1' });
      const p2 = await provider.createObject(tenantA, 'Patient', { name: 'P2' });
      const c1 = await provider.createObject(tenantA, 'CareTeam', { name: 'C1' });
      const c2 = await provider.createObject(tenantA, 'CareTeam', { name: 'C2' });

      // All should succeed
      await provider.createLink(tenantA, 'AssignedTo', p1._id, c1._id);
      await provider.createLink(tenantA, 'AssignedTo', p1._id, c2._id);
      await provider.createLink(tenantA, 'AssignedTo', p2._id, c1._id);
      await provider.createLink(tenantA, 'AssignedTo', p2._id, c2._id);
    });

    it('cardinality enforcement ignores deleted links', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'P' });
      const c1 = await provider.createObject(tenantA, 'CareTeam', { name: 'C1' });
      const c2 = await provider.createObject(tenantA, 'CareTeam', { name: 'C2' });

      const link = await provider.createLink(tenantA, 'PrimaryDoctor', p._id, c1._id);
      await provider.deleteLink(tenantA, 'PrimaryDoctor', link._id);

      // Should succeed because first link was deleted
      await provider.createLink(tenantA, 'PrimaryDoctor', p._id, c2._id);
    });
  });

  // ─── Traversal ───

  describe('traverse', () => {
    it('traverses a single-step path', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'Traveler' });
      const c1 = await provider.createObject(tenantA, 'CareTeam', { name: 'TeamX' });
      const c2 = await provider.createObject(tenantA, 'CareTeam', { name: 'TeamY' });
      await provider.createLink(tenantA, 'AssignedTo', p._id, c1._id);
      await provider.createLink(tenantA, 'AssignedTo', p._id, c2._id);

      const result = await provider.traverse(tenantA, p._id, {
        steps: [{ linkType: 'AssignedTo', direction: 'outbound' }],
      });

      expect(result.nodes).toHaveLength(2);
      expect(result.edges).toHaveLength(2);
      expect(result.totalCount).toBe(2);
    });

    it('traverses multi-step path', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'Start' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'Middle' });
      const a = await provider.createObject(tenantA, 'Appointment', { date: '2024-06-01' });

      // Create a link type for CareTeam -> Appointment (add to schema)
      const schema2: OntologySchema = {
        ...schema,
        version: 2,
        linkTypes: [
          ...schema.linkTypes,
          { name: 'Scheduled', fromType: 'CareTeam', toType: 'Appointment', cardinality: 'ONE_TO_MANY' },
        ],
      };
      await provider.applySchema(tenantA, schema2);

      await provider.createLink(tenantA, 'AssignedTo', p._id, c._id);
      await provider.createLink(tenantA, 'Scheduled', c._id, a._id);

      const result = await provider.traverse(tenantA, p._id, {
        steps: [
          { linkType: 'AssignedTo', direction: 'outbound' },
          { linkType: 'Scheduled', direction: 'outbound' },
        ],
      });

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]!._type).toBe('Appointment');
    });

    it('applies filter in traversal step', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'Start' });
      const c1 = await provider.createObject(tenantA, 'CareTeam', { name: 'Alpha' });
      const c2 = await provider.createObject(tenantA, 'CareTeam', { name: 'Beta' });
      await provider.createLink(tenantA, 'AssignedTo', p._id, c1._id);
      await provider.createLink(tenantA, 'AssignedTo', p._id, c2._id);

      const result = await provider.traverse(tenantA, p._id, {
        steps: [
          {
            linkType: 'AssignedTo',
            direction: 'outbound',
            filter: { field: 'name', operator: 'eq', value: 'Alpha' },
          },
        ],
      });

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]!.name).toBe('Alpha');
    });

    it('throws when path exceeds MAX_TRAVERSAL_DEPTH (10)', async () => {
      const steps = Array.from({ length: 11 }, () => ({
        linkType: 'AssignedTo',
        direction: 'outbound' as const,
      }));

      await expect(
        provider.traverse(tenantA, 'start-id', { steps }),
      ).rejects.toThrow(/exceeds maximum of 10/);
    });

    it('allows path at exactly MAX_TRAVERSAL_DEPTH (10)', async () => {
      const steps = Array.from({ length: 10 }, () => ({
        linkType: 'AssignedTo',
        direction: 'outbound' as const,
      }));

      // Should not throw — returns empty because no links found at depth
      const result = await provider.traverse(tenantA, 'start-id', { steps });
      expect(result.nodes).toHaveLength(0);
    });
  });

  // ─── Transactions ───

  describe('transactions', () => {
    it('commit persists changes', async () => {
      const tx = await provider.beginTransaction(tenantA);
      const obj = await tx.createObject('Patient', { name: 'TxPatient' });
      await tx.commit();

      const fetched = await provider.getObject(tenantA, 'Patient', obj._id);
      expect(fetched).not.toBeNull();
      expect(fetched!.name).toBe('TxPatient');
    });

    it('rollback reverts object creation', async () => {
      const tx = await provider.beginTransaction(tenantA);
      const obj = await tx.createObject('Patient', { name: 'Rollback' });
      await tx.rollback();

      const fetched = await provider.getObject(tenantA, 'Patient', obj._id);
      expect(fetched).toBeNull();
    });

    it('rollback reverts object update', async () => {
      const original = await provider.createObject(tenantA, 'Patient', { name: 'Before', age: 20 });
      const tx = await provider.beginTransaction(tenantA);
      await tx.updateObject('Patient', original._id, { age: 99 });
      await tx.rollback();

      const fetched = await provider.getObject(tenantA, 'Patient', original._id);
      expect(fetched!.age).toBe(20);
      expect(fetched!._version).toBe(1);
    });

    it('rollback reverts link creation', async () => {
      const p = await provider.createObject(tenantA, 'Patient', { name: 'P' });
      const c = await provider.createObject(tenantA, 'CareTeam', { name: 'C' });

      const tx = await provider.beginTransaction(tenantA);
      const link = await tx.createLink('AssignedTo', p._id, c._id);
      await tx.rollback();

      const fetched = await provider.getLink(tenantA, 'AssignedTo', link._id);
      expect(fetched).toBeNull();
    });

    it('rollback reverts soft-delete', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Undelete' });
      const tx = await provider.beginTransaction(tenantA);
      await tx.deleteObject('Patient', obj._id, 'soft');
      await tx.rollback();

      const fetched = await provider.getObject(tenantA, 'Patient', obj._id);
      expect(fetched).not.toBeNull();
      expect(fetched!._deletedAt).toBeUndefined();
    });

    it('prevents operations after commit', async () => {
      const tx = await provider.beginTransaction(tenantA);
      await tx.commit();
      await expect(tx.createObject('Patient', { name: 'Bad' })).rejects.toThrow('committed');
    });

    it('prevents operations after rollback', async () => {
      const tx = await provider.beginTransaction(tenantA);
      await tx.rollback();
      await expect(tx.createObject('Patient', { name: 'Bad' })).rejects.toThrow('rolled back');
    });
  });

  // ─── Versioning ───

  describe('versioning', () => {
    it('retrieves object at specific version', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'V1', age: 10 });
      await provider.updateObject(tenantA, 'Patient', obj._id, { age: 20 });
      await provider.updateObject(tenantA, 'Patient', obj._id, { age: 30 });

      const v1 = await provider.getObjectAtVersion(tenantA, 'Patient', obj._id, 1);
      expect(v1!.age).toBe(10);
      expect(v1!._version).toBe(1);

      const v2 = await provider.getObjectAtVersion(tenantA, 'Patient', obj._id, 2);
      expect(v2!.age).toBe(20);

      const v3 = await provider.getObjectAtVersion(tenantA, 'Patient', obj._id, 3);
      expect(v3!.age).toBe(30);
    });

    it('returns null for non-existent version', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'V' });
      const result = await provider.getObjectAtVersion(tenantA, 'Patient', obj._id, 99);
      expect(result).toBeNull();
    });

    it('retrieves object at specific time', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'TimeV', age: 10 });
      const afterCreate = new Date().toISOString();

      // Small delay to ensure different timestamps
      await new Promise((r) => setTimeout(r, 10));
      await provider.updateObject(tenantA, 'Patient', obj._id, { age: 20 });

      const atCreate = await provider.getObjectAtTime(tenantA, 'Patient', obj._id, afterCreate);
      expect(atCreate!.age).toBe(10);
    });

    it('returns null for time before object existed', async () => {
      const beforeCreate = new Date(Date.now() - 100000).toISOString();
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Future' });
      const result = await provider.getObjectAtTime(tenantA, 'Patient', obj._id, beforeCreate);
      expect(result).toBeNull();
    });
  });

  // ─── Tenant isolation ───

  describe('tenant isolation', () => {
    it('objects created by tenant A are invisible to tenant B', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Secret' });
      const result = await provider.getObject(tenantB, 'Patient', obj._id);
      expect(result).toBeNull();
    });

    it('queryObjects scoped to requesting tenant', async () => {
      await provider.createObject(tenantA, 'Patient', { name: 'TenantA' });
      await provider.createObject(tenantB, 'Patient', { name: 'TenantB' });

      const pageA = await provider.queryObjects(tenantA, 'Patient', { field: '_type', operator: 'eq', value: 'Patient' });
      expect(pageA.items.every((o) => o._tenantId === 'tenant-a')).toBe(true);

      const pageB = await provider.queryObjects(tenantB, 'Patient', { field: '_type', operator: 'eq', value: 'Patient' });
      expect(pageB.items.every((o) => o._tenantId === 'tenant-b')).toBe(true);
    });

    it('links scoped to requesting tenant', async () => {
      const pA = await provider.createObject(tenantA, 'Patient', { name: 'PA' });
      const cA = await provider.createObject(tenantA, 'CareTeam', { name: 'CA' });
      const link = await provider.createLink(tenantA, 'AssignedTo', pA._id, cA._id);

      const fromA = await provider.getLink(tenantA, 'AssignedTo', link._id);
      expect(fromA).not.toBeNull();

      const fromB = await provider.getLink(tenantB, 'AssignedTo', link._id);
      expect(fromB).toBeNull();
    });

    it('version history scoped to requesting tenant', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'VTenant' });
      const resultB = await provider.getObjectAtVersion(tenantB, 'Patient', obj._id, 1);
      expect(resultB).toBeNull();
    });
  });

  // ─── Bulk mutations ───

  describe('bulkMutate', () => {
    it('processes multiple operations', async () => {
      const result = await provider.bulkMutate(tenantA, {
        idempotencyKey: 'bulk-1',
        operations: [
          { type: 'createObject', objectType: 'Patient', properties: { name: 'Bulk1' } },
          { type: 'createObject', objectType: 'Patient', properties: { name: 'Bulk2' } },
        ],
      });
      expect(result.accepted).toBe(2);
      expect(result.failed).toBe(0);
    });

    it('returns cached result for duplicate idempotency key', async () => {
      const req: BulkMutationRequest = {
        idempotencyKey: 'idem-1',
        operations: [
          { type: 'createObject', objectType: 'Patient', properties: { name: 'Idem' } },
        ],
      };
      const first = await provider.bulkMutate(tenantA, req);
      const second = await provider.bulkMutate(tenantA, req);
      expect(second).toEqual(first);
    });

    it('reports failures per operation', async () => {
      const obj = await provider.createObject(tenantA, 'Patient', { name: 'Existing' });
      await provider.deleteObject(tenantA, 'Patient', obj._id, 'soft');

      const result = await provider.bulkMutate(tenantA, {
        idempotencyKey: 'bulk-fail',
        operations: [
          { type: 'createObject', objectType: 'Patient', properties: { name: 'OK' } },
          { type: 'updateObject', objectType: 'Patient', id: obj._id, properties: { name: 'Fail' } },
        ],
      });
      expect(result.accepted).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]!.operationIndex).toBe(1);
    });
  });

  // ─── Bulk upsert (atomic, full-state replace) ───

  describe('bulk upsert', () => {
    // Its own schema (version 2), applied after the file's version 1.
    const upsertSchema: OntologySchema = {
      version: 2,
      objectTypes: [
        {
          name: 'Invoice',
          properties: [
            { name: 'amountEur', type: 'Float' },
            { name: 'status', type: 'String' },
            { name: 'ontHash', type: 'String' },
            { name: 'loadedAt', type: 'String' },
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
      idempotencyKey: `upsert-${++batchSeq}`,
      atomic: true,
      operations,
      ...extra,
    });
    const countObjects = async (type: string, ctx: RequestContext = tenantA): Promise<number> =>
      (
        await provider.queryObjects(
          ctx,
          type,
          { field: '_id', operator: 'neq', value: 'no-such-id' },
          { includeDeleted: true },
        )
      ).totalCount;

    beforeEach(async () => {
      await provider.applySchema(tenantA, upsertSchema);
    });

    // S1
    it('keeps the caller id and creates the object at version 1', async () => {
      const result = await provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { amountEur: 10.5, status: 'open' })]),
      );
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
      expect(stored?._id).toBe('inv:t:1');
      expect(stored?._version).toBe(1);
      expect(result.upsert?.objects).toEqual({ created: 1, updated: 0, unchanged: 0 });
    });

    // S2
    it('a replayed batch is unchanged and writes no version', async () => {
      const ops = [obj('inv:t:1', { amountEur: 10.5, status: 'open' })];
      await provider.bulkMutate(tenantA, batch(ops));
      const replay = await provider.bulkMutate(tenantA, batch(ops));
      expect(replay.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
      expect(await countObjects('Invoice')).toBe(1);
      expect(await provider.getObjectAtVersion(tenantA, 'Invoice', 'inv:t:1', 2)).toBeNull();
    });

    // S3
    it('a changed property is a new version', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 10.5 })]));
      const result = await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 11 })]));
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
      expect(stored?._version).toBe(2);
      expect(stored?.amountEur).toBe(11);
    });

    // S4
    it('with compareProperty, a change to other properties alone is unchanged', async () => {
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
      expect(stored?.loadedAt).toBe('2026-01-01T00:00:00Z');
    });

    it('with compareProperty, a changed compare value is an update', async () => {
      const opts = { compareProperty: 'ontHash' };
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { ontHash: 'h1' })], opts));
      const result = await provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { ontHash: 'h2' })], opts),
      );
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
    });

    // S5
    it('a declared property missing from the batch reads back as null', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { amountEur: 10.5, status: 'open' })]),
      );
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 12 })]));
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
      expect(stored?.status).toBeNull();
      expect(stored?.ontHash).toBeNull();
    });

    it('JSON values equal in content, whatever their key order, are unchanged', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { meta: { a: 1, b: { c: 2, d: 3 } } })]),
      );
      const result = await provider.bulkMutate(
        tenantA,
        batch([obj('inv:t:1', { meta: { b: { d: 3, c: 2 }, a: 1 } })]),
      );
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1 });
    });

    // S6
    it('a batch with one invalid operation writes none of its operations', async () => {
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
      expect(await countObjects('Invoice')).toBe(0);
    });

    // S7
    it('a duplicate key in one batch is a VALIDATION_ERROR and writes nothing', async () => {
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:t:1', { amountEur: 1 }), obj('inv:t:1', { amountEur: 2 })]),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { operationIndex: 1 } });
      expect(await countObjects('Invoice')).toBe(0);
    });

    // S8
    it('a link upserted twice is one link, reported as created once', async () => {
      const ops = [
        obj('inv:t:1', {}),
        obj('sup:t:1', { name: 'Supplier A' }, 'Supplier'),
        link('BilledBy', 'inv:t:1', 'sup:t:1'),
      ];
      const first = await provider.bulkMutate(tenantA, batch(ops));
      const second = await provider.bulkMutate(tenantA, batch(ops));
      expect(first.upsert?.createdLinks).toHaveLength(1);
      expect(first.upsert?.createdLinks[0]).toMatchObject({
        linkType: 'BilledBy',
        fromId: 'inv:t:1',
        toId: 'sup:t:1',
      });
      expect(second.upsert?.createdLinks).toHaveLength(0);
      expect(second.upsert?.links).toEqual({ created: 0, updated: 0, unchanged: 1 });
      expect(
        (await provider.getLinks(tenantA, 'sup:t:1', 'BilledBy', 'inbound')).items,
      ).toHaveLength(1);
    });

    it('a link key is lk: plus 32 hex characters when the caller gives no id', async () => {
      const result = await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', {}),
          obj('sup:t:1', { name: 'A' }, 'Supplier'),
          link('Tagged', 'inv:t:1', 'sup:t:1'),
        ]),
      );
      expect(result.upsert?.createdLinks[0]?.linkId).toMatch(/^lk:[0-9a-f]{32}$/);
    });

    it('a caller link id with different endpoints is LINK_KEY_CONFLICT and writes nothing', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', {}),
          obj('sup:a', { name: 'A' }, 'Supplier'),
          obj('sup:b', { name: 'B' }, 'Supplier'),
          link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }),
        ]),
      );
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:t:2', {}), link('Tagged', 'inv:t:2', 'sup:b', { id: 'tag-1' })]),
        ),
      ).rejects.toMatchObject({ code: 'LINK_KEY_CONFLICT', details: { operationIndex: 1 } });
      expect(await countObjects('Invoice')).toBe(1);
    });

    // S9
    it('a link may precede its endpoints in the batch', async () => {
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

    // S10
    it('a link to a missing or soft-deleted endpoint fails the batch', async () => {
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
      expect(await countObjects('Invoice')).toBe(0);
    });

    // S11
    it('a second target for a MANY_TO_ONE link fails the batch', async () => {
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
      ).rejects.toMatchObject({ code: 'CARDINALITY_VIOLATION', details: { operationIndex: 1 } });
      expect(await provider.getObject(tenantA, 'Supplier', 'sup:b')).toBeNull();
      const links = await provider.getLinks(tenantA, 'inv:t:1', 'BilledBy', 'outbound');
      expect(links.items.map((l) => l._toId)).toEqual(['sup:a']);
    });

    // S12
    it("tenant B's batch never changes tenant A's object", async () => {
      await provider.bulkMutate(
        tenantA,
        batch([obj('inv:shared', { amountEur: 1, status: 'open' })]),
      );
      // Memory keys carry no tenant, so B's key is refused rather than written.
      const err = await provider
        .bulkMutate(tenantB, batch([obj('inv:shared', { amountEur: 9, status: 'hacked' })]))
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'ID_CONFLICT', category: 'conflict' });
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(tenantA.tenantId);
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:shared');
      expect(stored?.status).toBe('open');
      expect(stored?._version).toBe(1);
      expect(await provider.getObject(tenantB, 'Invoice', 'inv:shared')).toBeNull();
    });

    // S13
    it('upserts cannot be mixed with other operations, nor run without atomic', async () => {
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
          idempotencyKey: 'upsert-not-atomic',
          operations: [obj('inv:t:1', { amountEur: 1 })],
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([{ type: 'createObject', objectType: 'Invoice', properties: { amountEur: 2 } }]),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countObjects('Invoice')).toBe(0);
    });

    // S14
    it('a soft-deleted object is revived by an upsert, at the next version', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      await provider.deleteObject(tenantA, 'Invoice', 'inv:t:1', 'soft');
      const result = await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      expect(result.upsert?.objects).toEqual({ created: 0, updated: 1, unchanged: 0 });
      const stored = await provider.getObject(tenantA, 'Invoice', 'inv:t:1');
      expect(stored?._version).toBe(3);
      expect(stored?._deletedAt).toBeUndefined();
    });

    // S15
    it('rejects undeclared and system properties, without echoing their values', async () => {
      const undeclared = await provider
        .bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1, notDeclared: 'SECRET-123' })]))
        .catch((e: unknown) => e);
      expect(undeclared).toMatchObject({ code: 'UNKNOWN_PROPERTY' });
      expect((undeclared as Error).message).not.toContain('SECRET-123');
      await expect(
        provider.bulkMutate(tenantA, batch([obj('inv:t:1', { _tenantId: tenantB.tenantId })])),
      ).rejects.toMatchObject({ code: 'PROTECTED_FIELD' });
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([link('Tagged', 'inv:t:1', 'sup:t:1', { properties: { id: 'x' } })]),
        ),
      ).rejects.toMatchObject({ code: 'PROTECTED_FIELD' });
      expect(await countObjects('Invoice')).toBe(0);
    });

    it('compareProperty must be declared on the object type', async () => {
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([obj('inv:t:1', { amountEur: 1 })], { compareProperty: 'nope' }),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countObjects('Invoice')).toBe(0);
    });

    it('refuses an upsert that omits a required property, with VALIDATION_ERROR and nothing written', async () => {
      await expect(
        provider.bulkMutate(tenantA, batch([obj('sup:t:9', {}, 'Supplier')])),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countObjects('Supplier')).toBe(0);
    });

    it('with compareProperty set, every upserted object must carry it (VALIDATION_ERROR)', async () => {
      await expect(
        provider.bulkMutate(
          tenantA,
          batch(
            [obj('inv:t:1', { amountEur: 1, ontHash: 'h1' }), obj('inv:t:2', { amountEur: 2 })],
            { compareProperty: 'ontHash' },
          ),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countObjects('Invoice')).toBe(0);
    });

    it('a soft-deleted link upserted again is counted updated and reported as created', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', {}),
          obj('sup:t:1', { name: 'A' }, 'Supplier'),
          link('BilledBy', 'inv:t:1', 'sup:t:1', { id: 'lk-revive' }),
        ]),
      );
      await provider.deleteLink(tenantA, 'BilledBy', 'lk-revive');
      const again = await provider.bulkMutate(
        tenantA,
        batch([link('BilledBy', 'inv:t:1', 'sup:t:1', { id: 'lk-revive' })]),
      );
      expect(again.upsert?.links).toEqual({ created: 0, updated: 1, unchanged: 0 });
      expect(again.upsert?.createdLinks).toEqual([
        { linkType: 'BilledBy', linkId: 'lk-revive', fromId: 'inv:t:1', toId: 'sup:t:1' },
      ]);
    });

    it('an error message names the type and index, never a link key or object id', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', {}),
          obj('sup:t:1', { name: 'A' }, 'Supplier'),
          obj('sup:t:2', { name: 'B' }, 'Supplier'),
          link('BilledBy', 'inv:t:1', 'sup:t:1', { id: 'lk-secret-key' }),
        ]),
      );
      const err = await provider
        .bulkMutate(
          tenantA,
          batch([link('BilledBy', 'inv:t:1', 'sup:t:2', { id: 'lk-secret-key' })]),
        )
        .catch((e: unknown) => e as Error);
      expect((err as { code?: string }).code).toBe('LINK_KEY_CONFLICT');
      expect((err as Error).message).not.toContain('lk-secret-key');
      expect((err as Error).message).not.toContain('inv:t:1');
    });

    it('reports accepted operations, and no failures, for a successful batch', async () => {
      const result = await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', {}),
          obj('sup:t:1', { name: 'A' }, 'Supplier'),
          link('Tagged', 'inv:t:1', 'sup:t:1'),
        ]),
      );
      expect(result.accepted).toBe(3);
      expect(result.failed).toBe(0);
      expect(result.errors).toEqual([]);
    });
  });

  // ─── Index (no-op) ───

  describe('ensureIndex', () => {
    it('succeeds without error', async () => {
      await expect(provider.ensureIndex(tenantA, 'Patient', { field: 'name', indexType: 'BTREE' })).resolves.toBeUndefined();
    });
  });

  describe('links made with no schema applied', () => {
    // Their endpoint types are recorded as 'unknown'; they must still be read,
    // traversed, hidden and cascaded like any other link.
    it('are read, traversed, hidden with a soft-deleted endpoint, and cascade on hard delete', async () => {
      const bare = new MemoryStorageProvider();
      const a = await bare.createObject(tenantA, 'Patient', { name: 'A' });
      const b = await bare.createObject(tenantA, 'CareTeam', { name: 'B' });
      const c = await bare.createObject(tenantA, 'CareTeam', { name: 'C' });
      await bare.createLink(tenantA, 'AssignedTo', a._id, b._id);
      await bare.createLink(tenantA, 'AssignedTo', a._id, c._id);

      const live = await bare.getLinks(tenantA, a._id, 'AssignedTo', 'outbound');
      expect(live.items.map((l) => l._toId).sort()).toEqual([b._id, c._id].sort());
      const reached = await bare.traverse(tenantA, a._id, { steps: [{ linkType: 'AssignedTo', direction: 'outbound' }] });
      expect(reached.nodes.map((n) => n._id).sort()).toEqual([b._id, c._id].sort());

      await bare.deleteObject(tenantA, 'CareTeam', b._id, 'soft');
      expect((await bare.getLinks(tenantA, a._id, 'AssignedTo', 'outbound')).items.map((l) => l._toId)).toEqual([c._id]);

      await bare.deleteObject(tenantA, 'CareTeam', c._id, 'hard');
      const all = await bare.getLinks(tenantA, a._id, 'AssignedTo', 'outbound', { includeDeleted: true });
      expect(all.items.map((l) => l._toId)).toEqual([b._id]);
    });

    it("do not reach another tenant's object", async () => {
      const bare = new MemoryStorageProvider();
      const a = await bare.createObject(tenantA, 'Patient', { name: 'A' });
      const other = await bare.createObject(tenantB, 'CareTeam', { name: 'B' });
      await bare.createLink(tenantA, 'AssignedTo', a._id, other._id);
      expect((await bare.getLinks(tenantA, a._id, 'AssignedTo', 'outbound')).items).toEqual([]);
    });
  });

  describe('search', () => {
    it('a property named like an Object.prototype member is searched and highlighted', async () => {
      const p = new MemoryStorageProvider();
      await p.applySchema(tenantA, {
        version: 1,
        objectTypes: [{ name: 'Badge', properties: [{ name: 'constructor', type: 'String' }] }],
        linkTypes: [],
      } as OntologySchema);
      await p.createObject(tenantA, 'Badge', { constructor: 'STAFF' });
      for (const fields of [undefined, ['constructor']]) {
        const result = await p.searchObjects(tenantA, 'Badge', { query: 'staff', fields });
        expect(result.hits).toHaveLength(1);
        expect(result.hits[0]!.highlights).toEqual({ constructor: ['STAFF'] });
      }
    });
  });

  describe('bulk delete and re-target', () => {
    // Its own schema (version 3), applied after the file's version 1.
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
      idempotencyKey: `delete-${++batchSeq}`,
      atomic: true,
      operations,
      ...extra,
    });
    const liveLinks = async (linkType: string, fromId: string, ctx: RequestContext = tenantA) =>
      (await provider.getLinks(ctx, fromId, linkType, 'outbound')).items;
    const countObjects = async (type: string): Promise<number> =>
      (
        await provider.queryObjects(
          tenantA,
          type,
          { field: '_id', operator: 'neq', value: 'no-such-id' },
          { includeDeleted: true },
        )
      ).totalCount;

    beforeEach(async () => {
      await provider.applySchema(tenantA, delSchema);
    });

    // D1
    it('D1: deleting a live object soft-deletes it, bumps its version and keeps the history row', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      const r = await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
      expect(r.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 0, deleted: 1 });
      expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).toBeNull();
      const history = await provider.getObjectAtVersion(tenantA, 'Invoice', 'inv:t:1', 2);
      expect(history?._version).toBe(2);
      expect(history?._deletedAt).toBeDefined();
    });

    // D2
    it('D2: an absent or already deleted id is unchanged: no version, no history row', async () => {
      const absent = await provider.bulkMutate(tenantA, batch([delObj('inv:none')]));
      expect(absent.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
      const again = await provider.bulkMutate(tenantA, batch([delObj('inv:t:1')]));
      expect(again.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
      expect(await provider.getObjectAtVersion(tenantA, 'Invoice', 'inv:t:1', 3)).toBeNull();
    });

    // D3
    it('D3: a replayed delete batch is all unchanged', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      const ops = [delObj('inv:t:1')];
      await provider.bulkMutate(tenantA, batch(ops));
      const replay = await provider.bulkMutate(tenantA, batch(ops));
      expect(replay.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    });

    // D4
    it('D4: deleting an object soft-deletes its live links in both directions and counts them as cascaded', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', { amountEur: 1 }),
          obj('sup:a', { name: 'A' }, 'Supplier'),
          obj('sup:b', { name: 'B' }, 'Supplier'),
          link('BilledBy', 'inv:t:1', 'sup:a', { id: 'bb-1' }),
          link('Tagged', 'inv:t:1', 'sup:b', { id: 'tag-1' }),
          link('Disputes', 'sup:a', 'inv:t:1', { id: 'dis-1' }),
        ]),
      );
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
      const gone = await provider.getLinks(tenantA, 'inv:t:1', 'Tagged', 'outbound', {
        includeDeleted: true,
      });
      expect(gone.items[0]?._version).toBe(2);
    });

    // D5
    it('D5: deleteLink by key soft-deletes the link, by its derived key too; an absent key is unchanged', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', { amountEur: 1 }),
          obj('sup:a', { name: 'A' }, 'Supplier'),
          link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }),
          link('BilledBy', 'inv:t:1', 'sup:a'),
        ]),
      );
      const derived = (await provider.getLinks(tenantA, 'inv:t:1', 'BilledBy', 'outbound'))
        .items[0]!._id;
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

    // D6
    it('D6: an upsert and a delete of the same object in one batch fail the batch, nothing written', async () => {
      await expect(
        provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 }), delObj('inv:t:1')])),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await countObjects('Invoice')).toBe(0);
    });

    // D6b
    it('D6b: an upsert and a delete of the same link in one batch fail the batch', async () => {
      await provider.bulkMutate(
        tenantA,
        batch([
          obj('inv:t:1', {}),
          obj('sup:a', { name: 'A' }, 'Supplier'),
          link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }),
        ]),
      );
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([link('Tagged', 'inv:t:1', 'sup:a', { id: 'tag-1' }), delLink('Tagged', 'tag-1')]),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    // D7
    it('D7: a link to an object deleted in the same batch fails it with LINK_ENDPOINT_NOT_FOUND; the delete is not kept', async () => {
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

    // D8
    it('D8: a failure after the deletes keeps the deletes, their cascade and any replace from being written', async () => {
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

    // D9
    it('D9: an upsert revives a soft-deleted object; its cascaded links stay deleted until upserted again', async () => {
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
      expect(relink.upsert?.createdLinks.map((l) => l.linkId)).toEqual(['tag-1']);
      expect(await liveLinks('Tagged', 'inv:t:1')).toHaveLength(1);
    });

    // D10
    it('D10: another tenant deleting an id that exists only in this tenant is unchanged, with no conflict', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      const r = await provider.bulkMutate(tenantB, batch([delObj('inv:t:1')]));
      expect(r.upsert?.objects).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
      expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).not.toBeNull();
    });

    // D11
    it('D11: a hard delete in an atomic batch, and a deleteLink outside one, fail with VALIDATION_ERROR', async () => {
      await provider.bulkMutate(tenantA, batch([obj('inv:t:1', { amountEur: 1 })]));
      await expect(
        provider.bulkMutate(
          tenantA,
          batch([{ type: 'deleteObject', objectType: 'Invoice', id: 'inv:t:1', mode: 'hard' }]),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        provider.bulkMutate(tenantA, {
          idempotencyKey: 'non-atomic-link',
          operations: [delLink('Tagged', 'tag-1')],
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await provider.getObject(tenantA, 'Invoice', 'inv:t:1')).not.toBeNull();
    });

    // C1, C2
    it('C1/C2: a cascade over 10,000 links is refused whole with CASCADE_LIMIT_EXCEEDED; exactly 10,000 is accepted', async () => {
      const invoice = await provider.createObject(tenantA, 'Invoice', { amountEur: 1 });
      const suppliers: string[] = [];
      for (let i = 0; i < 10_001; i++) {
        suppliers.push((await provider.createObject(tenantA, 'Supplier', { name: `s${i}` }))._id);
      }
      for (const s of suppliers) await provider.createLink(tenantA, 'Tagged', invoice._id, s);

      await expect(
        provider.bulkMutate(tenantA, batch([delObj(invoice._id)])),
      ).rejects.toMatchObject({ code: 'CASCADE_LIMIT_EXCEEDED' });
      expect(await provider.getObject(tenantA, 'Invoice', invoice._id)).not.toBeNull();

      const first = (await provider.getLinks(tenantA, invoice._id, 'Tagged', 'outbound')).items[0]!;
      await provider.deleteLink(tenantA, 'Tagged', first._id);
      const ok = await provider.bulkMutate(tenantA, batch([delObj(invoice._id)]));
      expect(ok.upsert?.linksCascaded).toBe(10_000);
    }, 60_000);

    // R1
    it('R1: a MANY_TO_ONE re-target with replaceExisting replaces the live link and creates the new one', async () => {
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

    // R2
    it('R2: the same re-target without replaceExisting is a CARDINALITY_VIOLATION and the old link is intact', async () => {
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

    // R3
    it('R3: replaceExisting on a ONE_TO_ONE or MANY_TO_MANY link type fails the batch', async () => {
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

    // R4
    it('R4: replaceExisting when the live link already has the same key replaces nothing', async () => {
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

    // R5
    it('R5: two re-targets of one from in a batch fail the batch with VALIDATION_ERROR', async () => {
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

    // R6
    it('R6: a replace followed by a later failure leaves the old link live', async () => {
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
  });

  describe('applySchema autoVersion', () => {
    const auto = { autoVersion: true } as const;
    const itemA = (): OntologySchema =>
      ({
        version: 1,
        objectTypes: [{ name: 'Item', properties: [{ name: 'name', type: 'string' }] }],
        linkTypes: [],
      }) as OntologySchema;
    const itemB = (): OntologySchema =>
      ({
        version: 1,
        objectTypes: [
          {
            name: 'Item',
            properties: [
              { name: 'name', type: 'string' },
              { name: 'colour', type: 'string' },
            ],
          },
        ],
        linkTypes: [],
      }) as OntologySchema;

    it('V1: an empty storage takes version 1', async () => {
      const p = new MemoryStorageProvider();
      await expect(p.applySchema(tenantA, itemA(), auto)).resolves.toMatchObject({
        success: true,
        fromVersion: 0,
        toVersion: 1,
      });
    });

    it('V2: the same schema again keeps version 1 and records no new version', async () => {
      const p = new MemoryStorageProvider();
      await p.applySchema(tenantA, itemA(), auto);
      await expect(p.applySchema(tenantA, itemA(), auto)).resolves.toMatchObject({
        fromVersion: 1,
        toVersion: 1,
      });
      await expect(p.getSchema(tenantA, 2)).rejects.toThrow();
    });

    it('V3: a changed schema takes the next version, and getSchema returns it', async () => {
      const p = new MemoryStorageProvider();
      await p.applySchema(tenantA, itemA(), auto);
      await expect(p.applySchema(tenantA, itemB(), auto)).resolves.toMatchObject({
        fromVersion: 1,
        toVersion: 2,
      });
      const current = await p.getSchema(tenantA);
      expect(current.version).toBe(2);
      expect(current.objectTypes[0]!.properties.map((x) => x.name)).toContain('colour');
    });

    it('V3b: objects written before a property was added read it back as null', async () => {
      const p = new MemoryStorageProvider();
      await p.applySchema(tenantA, itemA(), auto);
      const made = await p.createObject(tenantA, 'Item', { name: 'kept' });
      await p.applySchema(tenantA, itemB(), auto);
      const back = await p.getObject(tenantA, 'Item', made._id);
      expect(back).toMatchObject({ name: 'kept' });
      expect((back as Record<string, unknown>)['colour'] ?? null).toBeNull();
    });

    it('V6: reverting to an earlier schema takes a new version', async () => {
      const p = new MemoryStorageProvider();
      await p.applySchema(tenantA, itemA(), auto);
      await p.applySchema(tenantA, itemB(), auto);
      await expect(p.applySchema(tenantA, itemA(), auto)).resolves.toMatchObject({ toVersion: 3 });
    });

    it('autoVersion ignores the version the caller passes', async () => {
      const p = new MemoryStorageProvider();
      await expect(
        p.applySchema(tenantA, { ...itemA(), version: 42 }, auto),
      ).resolves.toMatchObject({
        toVersion: 1,
      });
    });

    it('without options the given schema.version is used, as before', async () => {
      const p = new MemoryStorageProvider();
      await expect(p.applySchema(tenantA, { ...itemA(), version: 7 })).resolves.toMatchObject({
        toVersion: 7,
      });
      await expect(p.getSchema(tenantA, 7)).resolves.toMatchObject({ version: 7 });
    });
  });
});
