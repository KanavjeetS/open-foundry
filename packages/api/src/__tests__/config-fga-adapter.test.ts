/**
 * Tests for the OpenFGA client adapter in config.ts (createFgaClient). The SDK
 * client is replaced by a recording fake; the real enum values are kept.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const fake = vi.hoisted(() => ({
  constructed: [] as unknown[],
  writeTuples: vi.fn(async (..._args: unknown[]) => ({})),
  deleteTuples: vi.fn(async (..._args: unknown[]) => ({})),
  check: vi.fn(async (..._args: unknown[]) => ({ allowed: true })),
  listObjects: vi.fn(async (..._args: unknown[]) => ({ objects: ['invoice:i1'] })),
}));

vi.mock('@openfga/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openfga/sdk')>();
  class FakeOpenFgaClient {
    constructor(config: unknown) {
      fake.constructed.push(config);
    }
    writeTuples = fake.writeTuples;
    deleteTuples = fake.deleteTuples;
    check = fake.check;
    listObjects = fake.listObjects;
  }
  return { ...actual, OpenFgaClient: FakeOpenFgaClient };
});

import { ClientWriteRequestOnDuplicateWrites } from '@openfga/sdk';
import { createFgaClient } from '../config.js';

const TUPLES = [{ user: 'supplier:s1', relation: 'billed_by', object: 'invoice:i1' }];

describe('createFgaClient (OpenFGA adapter)', () => {
  beforeEach(() => {
    fake.constructed.length = 0;
    fake.writeTuples.mockClear();
    fake.deleteTuples.mockClear();
    fake.check.mockClear();
    fake.listObjects.mockClear();
  });

  it('builds the SDK client for the given API URL and store', async () => {
    await createFgaClient('http://openfga:8080', 'store-1');

    expect(fake.constructed).toEqual([{ apiUrl: 'http://openfga:8080', storeId: 'store-1' }]);
  });

  it('asks the SDK to ignore duplicate writes when onDuplicate is ignore', async () => {
    const fga = await createFgaClient('http://openfga:8080', 'store-1');

    await fga.writeTuples(TUPLES, { onDuplicate: 'ignore' });

    expect(fake.writeTuples).toHaveBeenCalledTimes(1);
    expect(fake.writeTuples.mock.calls[0]?.[0]).toEqual(TUPLES);
    expect(fake.writeTuples.mock.calls[0]?.[1]).toEqual({
      conflict: { onDuplicateWrites: ClientWriteRequestOnDuplicateWrites.Ignore },
    });
  });

  it('passes no conflict option when onDuplicate is not given', async () => {
    const fga = await createFgaClient('http://openfga:8080', 'store-1');

    await fga.writeTuples(TUPLES);

    expect(fake.writeTuples).toHaveBeenCalledTimes(1);
    expect(fake.writeTuples.mock.calls[0]?.[0]).toEqual(TUPLES);
    expect(fake.writeTuples.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('forwards check, listObjects and deleteTuples to the SDK unchanged', async () => {
    const fga = await createFgaClient('http://openfga:8080', 'store-1');

    await expect(fga.check({ user: 'user:alice', relation: 'viewer', object: 'invoice:i1' })).resolves.toEqual({
      allowed: true,
    });
    await expect(fga.listObjects({ user: 'user:alice', relation: 'viewer', type: 'invoice' })).resolves.toEqual({
      objects: ['invoice:i1'],
    });
    await fga.deleteTuples(TUPLES);

    expect(fake.check.mock.calls[0]?.[0]).toEqual({
      user: 'user:alice',
      relation: 'viewer',
      object: 'invoice:i1',
    });
    expect(fake.listObjects.mock.calls[0]?.[0]).toEqual({
      user: 'user:alice',
      relation: 'viewer',
      type: 'invoice',
    });
    expect(fake.deleteTuples.mock.calls[0]?.[0]).toEqual(TUPLES);
  });
});
