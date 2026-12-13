import { describe, it, expect } from 'vitest';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import type { OntologySchema, RequestContext } from '@openfoundry/spi';
import { applyStorageSchema } from '../storage-schema-version.js';

// Boot applies the parsed pack's schema with the storage choosing the version
// (patch 7). The memory provider keeps the ledger for the life of one instance,
// so a "restart" is a second boot against the same instance.

const bootCtx: RequestContext = { tenantId: 'system', actorId: 'boot' };

const packA = (): OntologySchema =>
  ({
    version: 1,
    objectTypes: [{ name: 'Invoice', properties: [{ name: 'number', type: 'string' }] }],
    linkTypes: [],
  }) as OntologySchema;

const packB = (): OntologySchema =>
  ({
    version: 1,
    objectTypes: [
      {
        name: 'Invoice',
        properties: [
          { name: 'number', type: 'string' },
          { name: 'currency', type: 'string' },
        ],
      },
    ],
    linkTypes: [],
  }) as OntologySchema;

describe('applyStorageSchema (boot)', () => {
  it('a first boot on an empty ledger records version 1 and sets the schema version', async () => {
    const storage = new MemoryStorageProvider();
    const schema = packA();
    await expect(applyStorageSchema(storage, bootCtx, schema)).resolves.toEqual({ version: 1, created: true });
    expect(schema.version).toBe(1);
  });

  it('a restart with an unchanged pack starts at the same version and records nothing', async () => {
    const storage = new MemoryStorageProvider();
    await applyStorageSchema(storage, bootCtx, packA());
    const schema = packA();
    await expect(applyStorageSchema(storage, bootCtx, schema)).resolves.toEqual({ version: 1, created: false });
    expect(schema.version).toBe(1);
  });

  it('a changed pack against a ledger at version 1 starts and records version 2', async () => {
    const storage = new MemoryStorageProvider();
    await applyStorageSchema(storage, bootCtx, packA());
    const schema = packB();
    await expect(applyStorageSchema(storage, bootCtx, schema)).resolves.toEqual({ version: 2, created: true });
    expect(schema.version).toBe(2);
    expect((await storage.getSchema(bootCtx)).version).toBe(2);
  });
});
