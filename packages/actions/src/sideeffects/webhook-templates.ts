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
 * Parse time reports a refused variable as a warning: the bundled packs must
 * still load on a deployment that does not set the allow-list. Execution
 * refuses the send.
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

/** A bare name, used for an effect's target or endpoint. */
const NAME_PATH = /^[A-Za-z_]\w*(?:\.\w+)*$/;

/** A well-formed ${NAME} placeholder. */
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** A dot-path token inside free text such as a URL (not part of a longer name). */
const URL_REFERENCE = /(?<![A-Za-z0-9_.-])([A-Za-z_]\w*)((?:\.\w+)+)/g;

/** A header name must be an RFC 9110 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const CR_OR_LF = /[\r\n]/;

/** C0 control characters and DEL. A header value or URL may not contain any. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;

/** A character above U+00FF cannot be sent in a header value. */
const ABOVE_LATIN1 = /[^\x00-\xff]/;

/** Root names that a webhook URL may never reference. */
const RESERVED_ROOTS = ['params', 'actor', 'action', 'now'] as const;

/**
 * A template failure that a retry cannot fix: a 4xx answer from the receiver,
 * a redirect, or any WebhookConfigError. SideEffectExecutor does not retry these.
 */
export class NonRetryableSideEffectError extends Error {
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableSideEffectError';
  }
}

/**
 * A webhook configuration or template failure: an unlisted or unset variable,
 * a malformed URL, a refused header. It is deterministic, so the action fails
 * under every rollback policy. Messages never contain a resolved value.
 */
export class WebhookConfigError extends NonRetryableSideEffectError {
  readonly configError = true;

  constructor(message: string) {
    super(message);
    this.name = 'WebhookConfigError';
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
    throw new WebhookConfigError(`${where} contains a malformed \${...} placeholder.`);
  }
  return value.replace(PLACEHOLDER, (_whole, name: string) => {
    if (!allowlist.has(name)) {
      throw new WebhookConfigError(
        `${where} uses environment variable ${name}, which is not on ${WEBHOOK_ENV_ALLOWLIST_VAR}.`,
      );
    }
    const resolved = env[name];
    if (resolved === undefined || resolved === '') {
      throw new WebhookConfigError(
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
 * The result may not contain a control character (C0 or DEL) or a character
 * above U+00FF, and must not be an object or missing.
 */
export function resolveHeaderValue(
  name: string,
  value: unknown,
  context: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
  allowlist: ReadonlySet<string>,
): string {
  if (typeof value !== 'string') {
    throw new WebhookConfigError(`Header "${name}" must be a string.`);
  }

  let resolved: string;
  const ref = isReference(value) ? lookupReference(value, context) : { found: false as const };
  if (ref.found) {
    const current = ref.value;
    if (current === null || current === undefined) {
      throw new WebhookConfigError(`Header "${name}" references a value that is not set.`);
    }
    if (typeof current === 'object') {
      throw new WebhookConfigError(`Header "${name}" must resolve to a scalar value.`);
    }
    resolved = String(current);
  } else {
    resolved = substitutePlaceholders(value, `Header "${name}"`, env, allowlist);
  }

  if (CR_OR_LF.test(resolved)) {
    throw new WebhookConfigError(
      `Header "${name}" resolves to a value containing a line break; the request was not sent.`,
    );
  }
  if (CONTROL_CHAR.test(resolved) || ABOVE_LATIN1.test(resolved)) {
    throw new WebhookConfigError(
      `Header "${name}" resolves to a value with a control character or a character above U+00FF; the request was not sent.`,
    );
  }
  return resolved;
}

/**
 * Checks a resolved webhook URL before any request is made. It must parse,
 * use http or https, and carry no username or password. The message never
 * contains the URL, which may hold a secret in its path or query.
 */
export function assertWebhookUrl(url: string): void {
  if (CR_OR_LF.test(url)) {
    throw new WebhookConfigError('Webhook URL contains a line break; the request was not sent.');
  }
  if (CONTROL_CHAR.test(url)) {
    throw new WebhookConfigError(
      'Webhook URL is invalid: it contains a control character; the request was not sent.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebhookConfigError(
      'Webhook URL is invalid: it must be an http or https URL with no username or password.',
    );
  }
  const schemeOk = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  if (!schemeOk || parsed.username !== '' || parsed.password !== '') {
    throw new WebhookConfigError(
      'Webhook URL is invalid: it must be an http or https URL with no username or password.',
    );
  }
}

// ---------------------------------------------------------------------------
// Preflight (run before any effect commits)
// ---------------------------------------------------------------------------

/**
 * Checks the parts of a webhook that do not depend on the action's effects: the
 * URL with its ${NAME} placeholders, and each header that is not a dot-path
 * reference. Body references, and header references, are resolved at send time,
 * after the effects have run. Throws a WebhookConfigError whose message names
 * variables and never holds a value.
 */
export function preflightWebhook(
  config: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
  allowlist: ReadonlySet<string>,
): void {
  const url = config['url'];
  if (typeof url !== 'string' || url === '') {
    throw new WebhookConfigError('Webhook url is missing.');
  }
  assertWebhookUrl(substitutePlaceholders(url, 'Webhook URL', env, allowlist));

  const headers = config['headers'];
  if (
    headers === undefined ||
    headers === null ||
    typeof headers !== 'object' ||
    Array.isArray(headers)
  ) {
    return;
  }
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === 'string' && isReference(value)) continue;
    resolveHeaderValue(name, value, {}, env, allowlist);
  }
}

// ---------------------------------------------------------------------------
// Parse-time validation
// ---------------------------------------------------------------------------

/**
 * Collects the dot-path references among the string leaves of a value, at
 * any depth.
 */
function collectReferences(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (isReference(value)) out.push(value);
  } else if (Array.isArray(value)) {
    value.forEach((item) => collectReferences(item, out));
  } else if (value !== null && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((item) => collectReferences(item, out));
  }
}

/**
 * Collects the dot-path references in a webhook's body and header values.
 * The executor pre-resolves these as link paths, as it does for event data.
 */
export function webhookReferencePaths(config: Record<string, unknown>): string[] {
  const paths: string[] = [];
  collectReferences(config['body'], paths);
  const headers = config['headers'];
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    collectReferences(headers, paths);
  }
  return paths;
}

/**
 * Checks every webhook side-effect in a manifest. Refusals are appended to
 * `errors`; unlisted or unset variables are appended to `warnings`, since the
 * run-time check refuses them when the action runs. The allow-list and the
 * values come from `env`, the same source the executor reads.
 *
 * - The URL may hold literal text and ${NAME} placeholders only. A dot-path
 *   that starts with a param, object, actor or action name is refused.
 * - Headers must have token names and string values.
 * - The body is not checked here. ${...} in a body is literal text.
 */
export function validateWebhookConfigs(
  manifest: ActionManifest,
  schema: ParsedSchema | undefined,
  errors: ManifestIssue[],
  warnings: ManifestIssue[] = [],
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const allowlist = parseEnvAllowlist(env[WEBHOOK_ENV_ALLOWLIST_VAR]);
  const roots = referencedRoots(manifest, schemaParamNames(manifest, schema));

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
      checkUrl(url, `${path}.url`, allowlist, env, errors, warnings, roots);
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
      checkPlaceholders(value, headerPath, allowlist, env, errors, warnings);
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
 * Roots that a webhook URL may not reference: the reserved names, the action's
 * params, and the names the manifest binds through its structure. Those are
 * the effect targets and link endpoints, the consent subject, the dot-paths
 * in effect expressions, in webhook bodies and headers, and in event data.
 *
 * Free text is not a binding and adds no roots: event types, precondition
 * errors and conditions. A dot-path in a URL is never resolved at run time,
 * so only a name the manifest actually uses can be mistaken for a reference.
 */
function referencedRoots(manifest: ActionManifest, paramNames: ReadonlySet<string>): Set<string> {
  const roots = new Set<string>([...RESERVED_ROOTS, ...paramNames]);
  const addBinding = (value: unknown): void => {
    if (typeof value === 'string' && NAME_PATH.test(value)) roots.add(value.split('.')[0]!);
  };
  const addReferences = (value: unknown): void => {
    const refs: string[] = [];
    collectReferences(value, refs);
    for (const ref of refs) roots.add(ref.split('.')[0]!);
  };

  for (const effect of manifest.effects) {
    const e = effect as unknown as Record<string, unknown>;
    for (const key of ['target', 'from', 'to', 'subject']) addBinding(e[key]);
    addReferences(e['set']);
    addReferences(e['properties']);
  }
  for (const se of manifest.sideEffects) {
    if (se.type === 'webhook') {
      for (const ref of webhookReferencePaths(se.config)) roots.add(ref.split('.')[0]!);
    } else if (se.type === 'event') {
      addReferences(se.config['data']);
    }
  }
  return roots;
}

function checkUrl(
  url: string,
  path: string,
  allowlist: ReadonlySet<string>,
  env: Readonly<Record<string, string | undefined>>,
  errors: ManifestIssue[],
  warnings: ManifestIssue[],
  roots: ReadonlySet<string>,
): void {
  checkPlaceholders(url, path, allowlist, env, errors, warnings);

  // Dot-paths in the URL that start with a forbidden root. The literal text
  // around a placeholder is not examined, so ${NAME}-only URLs are unaffected.
  const withoutPlaceholders = url.replace(PLACEHOLDER, '');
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
  env: Readonly<Record<string, string | undefined>>,
  errors: ManifestIssue[],
  warnings: ManifestIssue[],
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
      warnings.push({
        severity: 'warning',
        code: 'WEBHOOK_ENV_NOT_ALLOWED',
        message:
          `${path} uses environment variable ${name}, which is not on ${WEBHOOK_ENV_ALLOWLIST_VAR}. ` +
          'The action will be refused when it runs.',
        path,
      });
    } else if (!env[name]) {
      warnings.push({
        severity: 'warning',
        code: 'WEBHOOK_ENV_UNSET',
        message:
          `${path} uses environment variable ${name}, which is allow-listed but not set. ` +
          'The action will be refused when it runs.',
        path,
      });
    }
  }
}
