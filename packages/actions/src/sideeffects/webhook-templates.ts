/**
 * Webhook template rules (ct patch 1).
 *
 * Bodies and headers may hold dot-path references ("invoice.erpName",
 * "params.reason", "action.id", "actor.id") that resolve against the
 * side-effect context. Headers and the URL may also hold ${NAME}
 * placeholders, filled from the environment only when NAME is on the
 * WEBHOOK_ENV_ALLOWLIST list. ${...} in a body is literal text.
 *
 * Every value is resolved in one pass: a value inserted by resolution is
 * never scanned again.
 *
 * The same functions run at manifest parse time (validateWebhookConfigs) and
 * at execution time (SideEffectExecutor), so both agree on what is allowed.
 */

import type { ParsedSchema } from '@openfoundry/odl';

import type { ActionManifest, ManifestIssue } from '../parser/types.js';

// ---------------------------------------------------------------------------
// Constants and errors
// ---------------------------------------------------------------------------

/** Environment variable holding the comma-separated ${NAME} allow-list. */
export const WEBHOOK_ENV_ALLOWLIST_VAR = 'WEBHOOK_ENV_ALLOWLIST';

/** A dot-path reference such as "invoice.erpName" (at least one dot). */
const DOT_PATH = /^[A-Za-z_]\w*(?:\.\w+)+$/;

/** A well-formed ${NAME} placeholder. */
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** A dot-path token inside free text such as a URL (not part of a longer name). */
const URL_REFERENCE = /(?<![A-Za-z0-9_.-])([A-Za-z_]\w*)((?:\.\w+)+)/g;

/** A header name must be an RFC 9110 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const CR_OR_LF = /[\r\n]/;

/** Root names that a webhook URL may never reference. */
const RESERVED_ROOTS = ['params', 'actor', 'action', 'now'] as const;

/**
 * A template failure that a retry cannot fix: a bad placeholder, an
 * unlisted variable, a refused header, or a 4xx answer from the receiver.
 * SideEffectExecutor does not retry these.
 */
export class NonRetryableSideEffectError extends Error {
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableSideEffectError';
  }
}

// ---------------------------------------------------------------------------
// Allow-list and placeholders
// ---------------------------------------------------------------------------

/** Parses WEBHOOK_ENV_ALLOWLIST ("A, B,C") into a set of names. */
export function parseEnvAllowlist(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  );
}

/**
 * Names of the well-formed ${NAME} placeholders in a string. `wellFormed` is
 * false when the string holds a "${" that does not start a valid placeholder.
 */
export function placeholderNames(value: string): { names: string[]; wellFormed: boolean } {
  const names = [...value.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  const opens = value.split('${').length - 1;
  return { names, wellFormed: opens === names.length };
}

/**
 * Replaces each ${NAME} with its value from `env`. Fails if NAME is not on
 * the allow-list, or is allow-listed but unset or empty. Error messages name
 * the variable and never contain its value.
 */
export function substitutePlaceholders(
  value: string,
  where: string,
  env: Readonly<Record<string, string | undefined>>,
  allowlist: ReadonlySet<string>,
): string {
  if (!placeholderNames(value).wellFormed) {
    throw new NonRetryableSideEffectError(`${where} contains a malformed \${...} placeholder.`);
  }
  return value.replace(PLACEHOLDER, (_whole, name: string) => {
    if (!allowlist.has(name)) {
      throw new NonRetryableSideEffectError(
        `${where} uses environment variable ${name}, which is not on ${WEBHOOK_ENV_ALLOWLIST_VAR}.`,
      );
    }
    const resolved = env[name];
    if (resolved === undefined || resolved === '') {
      throw new NonRetryableSideEffectError(
        `${where} uses environment variable ${name}, which is allow-listed but not set.`,
      );
    }
    return resolved;
  });
}

// ---------------------------------------------------------------------------
// Dot-path references
// ---------------------------------------------------------------------------

/** True when the whole string is a dot-path reference (not a literal). */
export function isReference(value: string): boolean {
  return DOT_PATH.test(value);
}

/**
 * Looks up a dot-path in the context, using own properties only. A path whose
 * root is not in the context is not a reference (`found: false`), so the
 * string stays literal. An OntologyObject resolves to its `_id`, as it does
 * for effects and event data, so internal fields never reach a webhook.
 */
export function lookupReference(
  expression: string,
  context: Readonly<Record<string, unknown>>,
): { found: true; value: unknown } | { found: false } {
  const parts = expression.split('.');
  const root = parts[0]!;
  if (!Object.prototype.hasOwnProperty.call(context, root)) return { found: false };

  let current: unknown = context;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: true, value: null };
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) {
      return { found: true, value: null };
    }
    current = (current as Record<string, unknown>)[part];
  }

  if (
    current !== null &&
    typeof current === 'object' &&
    Object.prototype.hasOwnProperty.call(current, '_id') &&
    Object.prototype.hasOwnProperty.call(current, '_type')
  ) {
    return { found: true, value: (current as Record<string, unknown>)['_id'] };
  }
  return { found: true, value: current ?? null };
}

/**
 * Resolves the string leaves of a body. A string that is exactly one
 * reference becomes the referenced value and keeps its type. Other strings
 * are returned unchanged. Object keys are never rewritten.
 */
export function resolveBodyTemplate(
  value: unknown,
  context: Readonly<Record<string, unknown>>,
): unknown {
  if (typeof value === 'string') {
    if (!isReference(value)) return value;
    const ref = lookupReference(value, context);
    return ref.found ? ref.value : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveBodyTemplate(item, context));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        resolveBodyTemplate(item, context),
      ]),
    );
  }
  return value;
}

/**
 * Resolves one header value. A value that is exactly one reference becomes
 * the referenced scalar. Otherwise ${NAME} placeholders are substituted.
 * The result may not contain CR or LF, and must not be an object or missing.
 */
export function resolveHeaderValue(
  name: string,
  value: unknown,
  context: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
  allowlist: ReadonlySet<string>,
): string {
  if (typeof value !== 'string') {
    throw new NonRetryableSideEffectError(`Header "${name}" must be a string.`);
  }

  let resolved: string;
  const ref = isReference(value) ? lookupReference(value, context) : { found: false as const };
  if (ref.found) {
    const current = ref.value;
    if (current === null || current === undefined) {
      throw new NonRetryableSideEffectError(`Header "${name}" references a value that is not set.`);
    }
    if (typeof current === 'object') {
      throw new NonRetryableSideEffectError(`Header "${name}" must resolve to a scalar value.`);
    }
    resolved = String(current);
  } else {
    resolved = substitutePlaceholders(value, `Header "${name}"`, env, allowlist);
  }

  if (CR_OR_LF.test(resolved)) {
    throw new NonRetryableSideEffectError(
      `Header "${name}" resolves to a value containing a line break; the request was not sent.`,
    );
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Parse-time validation
// ---------------------------------------------------------------------------

/**
 * Collects the dot-path references in a webhook's body and header values.
 * The executor pre-resolves these as link paths, as it does for event data.
 */
export function webhookReferencePaths(config: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (isReference(value)) paths.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value !== null && typeof value === 'object') {
      Object.values(value as Record<string, unknown>).forEach(visit);
    }
  };
  visit(config['body']);
  const headers = config['headers'];
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    Object.values(headers as Record<string, unknown>).forEach(visit);
  }
  return paths;
}

/**
 * Checks every webhook side-effect in a manifest and appends issues to
 * `errors`. Runs at parse and load time, so a refused template never reaches
 * execution.
 *
 * - The URL may hold literal text and allow-listed ${NAME} placeholders only.
 *   A dot-path that starts with a param, object, actor or action name is refused.
 * - Headers must have token names and string values. Their placeholders must
 *   be allow-listed.
 * - The body is not checked here. ${...} in a body is literal text.
 */
export function validateWebhookConfigs(
  manifest: ActionManifest,
  schema: ParsedSchema | undefined,
  errors: ManifestIssue[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const allowlist = parseEnvAllowlist(env[WEBHOOK_ENV_ALLOWLIST_VAR]);
  const paramNames = schemaParamNames(manifest, schema);

  manifest.sideEffects.forEach((se, index) => {
    if (se.type !== 'webhook') return;
    const path = `sideEffects[${index}].config`;
    const config = se.config;

    // URL
    const url = config['url'];
    if (typeof url !== 'string' || url.length === 0) {
      errors.push({
        severity: 'error',
        code: 'MISSING_FIELD',
        message: `${path}.url is required and must be a non-empty string.`,
        path: `${path}.url`,
      });
    } else {
      checkUrl(url, `${path}.url`, allowlist, errors, () =>
        referencedRoots(manifest, index, paramNames),
      );
    }

    // Headers
    const headers = config['headers'];
    if (headers === undefined) return;
    if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
      errors.push({
        severity: 'error',
        code: 'WEBHOOK_HEADER_INVALID',
        message: `${path}.headers must be a mapping of header names to string values.`,
        path: `${path}.headers`,
      });
      return;
    }
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      const headerPath = `${path}.headers.${name}`;
      if (!HEADER_NAME.test(name)) {
        errors.push({
          severity: 'error',
          code: 'WEBHOOK_HEADER_INVALID',
          message: `${path}.headers has an invalid header name "${name}".`,
          path: headerPath,
        });
        continue;
      }
      if (typeof value !== 'string') {
        errors.push({
          severity: 'error',
          code: 'WEBHOOK_HEADER_INVALID',
          message: `${headerPath} must be a string.`,
          path: headerPath,
        });
        continue;
      }
      checkPlaceholders(value, headerPath, allowlist, errors);
    }
  });
}

function schemaParamNames(manifest: ActionManifest, schema: ParsedSchema | undefined): Set<string> {
  const names = new Set<string>();
  const actionType = schema?.actionTypes.find((a) => a.name === manifest.action);
  for (const field of actionType?.fields ?? []) {
    if (field.directives.some((d) => d.kind === 'param')) names.add(field.name);
  }
  return names;
}

/**
 * Roots that a URL may not reference: the reserved names, the action's
 * params, and any root that a dot-path elsewhere in the manifest uses (the
 * manifest's own effects, preconditions and other side-effects).
 */
function referencedRoots(
  manifest: ActionManifest,
  webhookIndex: number,
  paramNames: ReadonlySet<string>,
): Set<string> {
  const roots = new Set<string>([...RESERVED_ROOTS, ...paramNames]);
  const others = {
    effects: manifest.effects,
    preconditions: manifest.preconditions,
    sideEffects: manifest.sideEffects.map((se, index) => {
      if (index !== webhookIndex) return se;
      const { url: _url, ...rest } = se.config;
      return { ...se, config: rest };
    }),
  };
  const otherText = JSON.stringify(others);
  for (const match of otherText.matchAll(/(?<![A-Za-z0-9_.-])([A-Za-z_]\w*)\.\w/g)) {
    roots.add(match[1]!);
  }
  return roots;
}

function checkUrl(
  url: string,
  path: string,
  allowlist: ReadonlySet<string>,
  errors: ManifestIssue[],
  rootsFor: () => Set<string>,
): void {
  checkPlaceholders(url, path, allowlist, errors);

  // Dot-paths in the URL that start with a forbidden root. The literal text
  // around a placeholder is not examined, so ${NAME}-only URLs are unaffected.
  const withoutPlaceholders = url.replace(PLACEHOLDER, '');
  const roots = rootsFor();
  for (const match of withoutPlaceholders.matchAll(URL_REFERENCE)) {
    const root = match[1]!;
    if (roots.has(root)) {
      errors.push({
        severity: 'error',
        code: 'WEBHOOK_URL_REFERENCE',
        message:
          `${path} contains the reference "${match[0]}". ` +
          'A webhook URL may hold only literal text and ${NAME} placeholders.',
        path,
      });
      return;
    }
  }
}

function checkPlaceholders(
  value: string,
  path: string,
  allowlist: ReadonlySet<string>,
  errors: ManifestIssue[],
): void {
  const { names, wellFormed } = placeholderNames(value);
  if (!wellFormed) {
    errors.push({
      severity: 'error',
      code: 'WEBHOOK_TEMPLATE_SYNTAX',
      message: `${path} contains a malformed \${...} placeholder. Use \${NAME} with a valid name.`,
      path,
    });
  }
  for (const name of names) {
    if (!allowlist.has(name)) {
      errors.push({
        severity: 'error',
        code: 'WEBHOOK_ENV_NOT_ALLOWED',
        message: `${path} uses environment variable ${name}, which is not on ${WEBHOOK_ENV_ALLOWLIST_VAR}.`,
        path,
      });
    }
  }
}
