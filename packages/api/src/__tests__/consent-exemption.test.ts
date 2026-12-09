/**
 * Pack-level consent exemption (ct patch 3).
 *
 * A pack may list object types under `consent.exemptObjectTypes` in pack.yaml.
 * Those types skip the consent check entirely (returned unredacted, no consent
 * record needed). Every other type keeps the existing consent behaviour.
 *
 * Tests use a real ConsentService over MemoryConsentStore with no consent
 * records and the direct-care exemption explicitly OFF, so the outcome depends
 * only on the exemption set, never on CONSENT_DIRECT_CARE_EXEMPTION.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OntologyObject } from '@openfoundry/spi';
import { ConsentService, MemoryConsentStore } from '@openfoundry/security';
import type { AuthorizationService } from '@openfoundry/security';
import { loadDomainPacks } from '../schema-loader.js';
import type { LoadedSchema } from '../schema-loader.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import type { RestRequest, RestRoute } from '../rest/types.js';
import type { ApiDependencies, AuthenticatedUserInfo, ResolverContext } from '../graphql/types.js';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FIXTURE_ODL = readFileSync(join(FIXTURES, 'consent-exempt', 'schema', 'ops.odl'), 'utf-8');

// ─── Manifest validation (schema loader) ───

function packYaml(name: string, consentBlock: string): string {
  return [
    `name: ${name}`,
    'version: 0.1.0',
    `namespace: test.${name}`,
    'schema:',
    '  - schema/ops.odl',
    consentBlock,
  ].join('\n');
}

function writePack(root: string, dirName: string, yaml: string, odl: string): void {
  const dir = join(root, dirName);
  mkdirSync(join(dir, 'schema'), { recursive: true });
  writeFileSync(join(dir, 'pack.yaml'), yaml);
  writeFileSync(join(dir, 'schema', 'ops.odl'), odl);
}

describe('pack consent exemption: manifest validation', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'consent-exempt-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('exposes exemptObjectTypes from the fixture pack', async () => {
    const loaded: LoadedSchema = await loadDomainPacks(FIXTURES, ['consent-exempt'], []);
    expect([...loaded.consentExemptTypes].sort()).toEqual(['Invoice', 'Supplier']);
  });

  it('a pack without a consent block contributes no exemptions', async () => {
    const loaded: LoadedSchema = await loadDomainPacks(FIXTURES, ['external-pack'], []);
    expect(loaded.consentExemptTypes.size).toBe(0);
  });

  it('rejects an exempt type that the pack does not define', async () => {
    writePack(
      root,
      'consent-unknown',
      packYaml('consent-unknown', 'consent:\n  exemptObjectTypes:\n    - Invoice\n    - Ghost\n'),
      FIXTURE_ODL,
    );
    await expect(loadDomainPacks(root, ['consent-unknown'], [])).rejects.toThrow(
      /consent-unknown.*Ghost/,
    );
  });

  it('a pack cannot exempt an object type owned by another pack', async () => {
    writePack(root, 'consent-owner', packYaml('consent-owner', ''), FIXTURE_ODL);
    writePack(
      root,
      'consent-cross',
      packYaml('consent-cross', 'consent:\n  exemptObjectTypes:\n    - Invoice\n'),
      'extend schema @namespace(name: "test.consent.cross", version: "0.1.0")\n\n' +
        'type Shipment @objectType {\n  id: ID! @primary\n  reference: String!\n}\n',
    );
    await expect(loadDomainPacks(root, ['consent-owner', 'consent-cross'], [])).rejects.toThrow(
      /consent-cross.*Invoice/,
    );
  });

  it('rejects exemptObjectTypes that is not a list', async () => {
    writePack(
      root,
      'consent-scalar',
      packYaml('consent-scalar', 'consent:\n  exemptObjectTypes: Invoice\n'),
      FIXTURE_ODL,
    );
    await expect(loadDomainPacks(root, ['consent-scalar'], [])).rejects.toThrow(
      /exemptObjectTypes/,
    );
  });

  it('rejects exemptObjectTypes entries that are not strings', async () => {
    writePack(
      root,
      'consent-numeric',
      packYaml('consent-numeric', 'consent:\n  exemptObjectTypes:\n    - Invoice\n    - 42\n'),
      FIXTURE_ODL,
    );
    await expect(loadDomainPacks(root, ['consent-numeric'], [])).rejects.toThrow(
      /exemptObjectTypes/,
    );
  });

  it('rejects a consent block that is not an object', async () => {
    writePack(root, 'consent-shape', packYaml('consent-shape', 'consent: Invoice\n'), FIXTURE_ODL);
    await expect(loadDomainPacks(root, ['consent-shape'], [])).rejects.toThrow(/consent/);
  });
});

// ─── API boundary (GraphQL + REST) ───

interface ApiFixture {
  deps: ApiDependencies;
  consentService: ConsentService;
  checkSingleObject: ReturnType<typeof vi.spyOn>;
  filterList: ReturnType<typeof vi.spyOn>;
  objectGet: ReturnType<typeof vi.fn>;
  objectQuery: ReturnType<typeof vi.fn>;
  listObjects: ReturnType<typeof vi.fn>;
}

const USER: AuthenticatedUserInfo = {
  id: 'user-1',
  name: 'Buyer',
  email: 'buyer@example.test',
  roles: ['buyer'],
  groups: [],
  tenantId: 'tenant-1',
};

function obj(type: string, id: string, fields: Record<string, unknown>): OntologyObject {
  return {
    _tenantId: 'tenant-1',
    _type: type,
    _id: id,
    _version: 1,
    _createdAt: '2026-01-01T00:00:00Z',
    _updatedAt: '2026-01-01T00:00:00Z',
    ...fields,
  } as OntologyObject;
}

const INVOICES = [
  obj('Invoice', 'i-1', { invoiceNumber: 'INV-1', amount: 120, status: 'OPEN' }),
  obj('Invoice', 'i-2', { invoiceNumber: 'INV-2', amount: 80, status: 'PAID' }),
];
const EMPLOYEES = [
  obj('Employee', 'e-1', {
    fullName: 'Alice Example',
    email: 'alice@example.test',
    department: 'Finance',
  }),
  obj('Employee', 'e-2', { fullName: 'Bob Example', email: 'bob@example.test', department: 'Ops' }),
];

/**
 * Real ConsentService, no consent records, exemption OFF. Only the exemption
 * set (`exempt`) varies between tests.
 */
function buildApi(
  parsed: LoadedSchema['parsed'],
  exempt: ReadonlySet<string> | undefined,
): ApiFixture {
  const consentService = new ConsentService(
    new MemoryConsentStore(),
    {} as unknown as AuthorizationService,
    { directCareExemptionEnabled: false },
  );
  const objectGet = vi.fn(
    async (type: string, id: string) =>
      [...INVOICES, ...EMPLOYEES].find((o) => o._type === type && o._id === id) ?? null,
  );
  const objectQuery = vi.fn(async (type: string) => {
    const items = type === 'Invoice' ? INVOICES : EMPLOYEES;
    return { items, totalCount: items.length, hasNextPage: false };
  });
  const listObjects = vi.fn(async (_user: string, _rel: string, fgaType: string) =>
    (fgaType === 'invoice' ? INVOICES : EMPLOYEES).map((o) => `${fgaType}:${o._id}`),
  );

  const deps = {
    schema: parsed,
    objectManager: { get: objectGet, query: objectQuery, search: vi.fn() },
    linkManager: {},
    actionExecutor: { execute: vi.fn() },
    authorizationService: {
      check: vi.fn().mockResolvedValue(true),
      listObjects,
      getVisibleFields: vi.fn().mockReturnValue(undefined),
      redactFields: vi.fn((_u: string, _r: string[], _t: string, o: Record<string, unknown>) => ({
        data: o,
        _redactedFields: [],
      })),
      redactFieldsBatch: vi.fn(
        (_u: string, _r: string[], _t: string, os: Record<string, unknown>[]) =>
          os.map((o) => ({ data: o, _redactedFields: [] })),
      ),
      clearFieldCache: vi.fn(),
    },
    authenticator: {},
    consentService,
    consentExemptTypes: exempt,
    auditWriter: undefined,
    storage: {},
  } as unknown as ApiDependencies;

  return {
    deps,
    consentService,
    checkSingleObject: vi.spyOn(consentService, 'checkSingleObject'),
    filterList: vi.spyOn(consentService, 'filterList'),
    objectGet,
    objectQuery,
    listObjects,
  };
}

function resolverCtx(deps: ApiDependencies): ResolverContext {
  return {
    requestContext: { tenantId: USER.tenantId, actorId: USER.id, traceId: 'trace-test' },
    user: USER,
    deps,
  } as unknown as ResolverContext;
}

function findRoute(routes: RestRoute[], method: string, pattern: string): RestRoute {
  const route = routes.find((r) => r.method === method && r.pattern === pattern);
  if (!route) throw new Error(`no route ${method} ${pattern}`);
  return route;
}

function restReq(path: string, params: Record<string, string> = {}): RestRequest {
  return { method: 'GET', path, params, query: {}, body: undefined, user: USER } as RestRequest;
}

describe('pack consent exemption: API boundary', () => {
  let parsed: LoadedSchema['parsed'];

  beforeAll(async () => {
    const loaded = await loadDomainPacks(FIXTURES, ['consent-exempt'], []);
    parsed = loaded.parsed;
  });

  beforeEach(() => {
    // The exemption must not depend on the env flag (acceptance: env unset/false).
    delete process.env['CONSENT_DIRECT_CARE_EXEMPTION'];
  });

  describe('GraphQL', () => {
    it('exempt type: single-object query returns unredacted with no consent record', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const { resolvers } = generateResolvers(parsed, api.deps);
      const result = await (
        resolvers['Query']!['invoice'] as (...a: unknown[]) => Promise<Record<string, unknown>>
      )(null, { id: 'i-1' }, resolverCtx(api.deps));
      expect(result['_consentRestricted']).toBe(false);
      expect(result['invoiceNumber']).toBe('INV-1');
      expect(result['amount']).toBe(120);
      expect(api.checkSingleObject).not.toHaveBeenCalled();
    });

    it('exempt type: list query returns every row with no consent record', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const { resolvers } = generateResolvers(parsed, api.deps);
      const result = (await (
        resolvers['Query']!['invoices'] as (...a: unknown[]) => Promise<Record<string, unknown>>
      )(null, { first: 10 }, resolverCtx(api.deps))) as { totalCount: number; edges: unknown[] };
      expect(result.totalCount).toBe(2);
      expect(result.edges).toHaveLength(2);
      expect(api.filterList).not.toHaveBeenCalled();
    });

    it('non-exempt type in the same pack: single-object query is still redacted', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const { resolvers } = generateResolvers(parsed, api.deps);
      const result = await (
        resolvers['Query']!['employee'] as (...a: unknown[]) => Promise<Record<string, unknown>>
      )(null, { id: 'e-1' }, resolverCtx(api.deps));
      expect(result['_consentRestricted']).toBe(true);
      expect(result['fullName']).toBeNull();
      expect(result['email']).toBeNull();
      expect(result['id']).toBe('e-1');
      expect(api.checkSingleObject).toHaveBeenCalledTimes(1);
    });

    it('non-exempt type in the same pack: list query still excludes unconsented rows', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const { resolvers } = generateResolvers(parsed, api.deps);
      const result = (await (
        resolvers['Query']!['employees'] as (...a: unknown[]) => Promise<Record<string, unknown>>
      )(null, { first: 10 }, resolverCtx(api.deps))) as { totalCount: number; edges: unknown[] };
      expect(result.totalCount).toBe(0);
      expect(result.edges).toHaveLength(0);
      expect(api.filterList).toHaveBeenCalled();
    });

    it('no exemption set (pack without consent block): behaviour is unchanged', async () => {
      const api = buildApi(parsed, undefined);
      const { resolvers } = generateResolvers(parsed, api.deps);
      const result = await (
        resolvers['Query']!['invoice'] as (...a: unknown[]) => Promise<Record<string, unknown>>
      )(null, { id: 'i-1' }, resolverCtx(api.deps));
      expect(result['_consentRestricted']).toBe(true);
      expect(result['invoiceNumber']).toBeNull();
    });
  });

  describe('REST', () => {
    it('exempt type: GET by id returns unredacted with no consent record', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const routes = generateRestRoutes(parsed, api.deps);
      const route = findRoute(routes, 'GET', '/api/v1/invoices/:id');
      const res = await route.handler(
        restReq('/api/v1/invoices/i-1', { id: 'i-1' }),
        resolverCtx(api.deps),
      );
      expect(res.status).toBe(200);
      const body = res.body as { data: Record<string, unknown> };
      expect(body.data['_consentRestricted']).toBe(false);
      expect(body.data['invoiceNumber']).toBe('INV-1');
      expect(api.checkSingleObject).not.toHaveBeenCalled();
    });

    it('exempt type: list returns every row with no consent record', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const routes = generateRestRoutes(parsed, api.deps);
      const route = findRoute(routes, 'GET', '/api/v1/invoices');
      const res = await route.handler(restReq('/api/v1/invoices'), resolverCtx(api.deps));
      expect(res.status).toBe(200);
      expect((res.body as { data: unknown[] }).data).toHaveLength(2);
      expect(api.filterList).not.toHaveBeenCalled();
    });

    it('non-exempt type in the same pack: GET by id is still redacted', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const routes = generateRestRoutes(parsed, api.deps);
      const route = findRoute(routes, 'GET', '/api/v1/employees/:id');
      const res = await route.handler(
        restReq('/api/v1/employees/e-1', { id: 'e-1' }),
        resolverCtx(api.deps),
      );
      expect(res.status).toBe(200);
      const body = res.body as { data: Record<string, unknown> };
      expect(body.data['_consentRestricted']).toBe(true);
      expect(body.data['fullName']).toBeNull();
    });

    it('non-exempt type in the same pack: list still excludes unconsented rows', async () => {
      const api = buildApi(parsed, new Set(['Invoice']));
      const routes = generateRestRoutes(parsed, api.deps);
      const route = findRoute(routes, 'GET', '/api/v1/employees');
      const res = await route.handler(restReq('/api/v1/employees'), resolverCtx(api.deps));
      expect((res.body as { data: unknown[] }).data).toHaveLength(0);
    });
  });
});
