/**
 * Boot's storage schema step (patch 7, D4). The storage chooses the schema
 * version from what it applies; the parsed pack takes that version, so the
 * version recorded in storage is the version the server reports.
 */

import type { OntologySchema, RequestContext, StorageProvider } from '@openfoundry/spi';

/**
 * Applies `schema` with the storage choosing its version. Sets `schema.version`
 * to that version. `created` is true when this call recorded a new version.
 */
export async function applyStorageSchema(
  storage: Pick<StorageProvider, 'applySchema'>,
  ctx: RequestContext,
  schema: OntologySchema,
): Promise<{ version: number; created: boolean }> {
  const applied = await storage.applySchema(ctx, schema, { autoVersion: true });
  schema.version = applied.toVersion;
  return { version: applied.toVersion, created: applied.toVersion !== applied.fromVersion };
}
