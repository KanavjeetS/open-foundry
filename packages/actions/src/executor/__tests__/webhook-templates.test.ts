/**
 * Webhook templating through the ActionExecutor (ct patch 1).
 *
 * Runs manifests through the real ActionExecutor and SideEffectExecutor and
 * checks what reaches the HTTP layer, the audit trail, the action result and
 * the executor's logger. The logger is replaced here so its output can be
 * inspected; the other executor tests are not affected.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const captured = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock('@openfoundry/observability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openfoundry/observability')>();
  const record = (...args: unknown[]): void => {
    captured.lines.push(
      args
        .map((arg) => {
          try {
            return `${String(arg)} ${JSON.stringify(arg)}`;
          } catch {
            return String(arg);
          }
        })
        .join(' '),
    );
  };
  const logger: Record<string, unknown> = {
    trace: record,
    debug: record,
    info: record,
    warn: record,
    error: record,
    fatal: record,
  };
  logger['child'] = () => logger;
  return { ...actual, createLogger: () => logger };
});

import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import type { ParsedSchema } from '@openfoundry/odl';
import type { RequestContext } from '@openfoundry/spi';

import { parseActionManifest } from '../../parser/index.js';
import type { ActionManifest } from '../../parser/types.js';
import { SideEffectExecutor } from '../../sideeffects/side-effect-executor.js';
import type { HttpClient, HttpResponse } from '../../sideeffects/types.js';
import { ActionExecutor } from '../action-executor.js';
import type {
  ActionActor,
  ActionContext,
  AuditWriter,
  CelEvaluator,
  SecurityLayer,
} from '../types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TOKEN_SENTINEL = 'sentinel-token-c0ffee';
const SECRET_SENTINEL = 'sentinel-secret-x-9d2e';
/** A secret carried in the resolved URL path (a Slack-style webhook token). */
const URL_SECRET = 'url-secret-41c-sentinel';

const REQ_CTX: RequestContext = {
  tenantId: 'trust-01',
  actorId: 'dr-smith',
  traceId: 'trace-webhook',
};

const ACTOR: ActionActor = { id: 'dr-smith', type: 'user', roles: ['clinician'] };
const ACTION_CTX: ActionContext = { requestContext: REQ_CTX };

// The executor only reads objectTypes, linkTypes and actionTypes; these
// manifests declare no effects, so an empty schema is enough.
const EMPTY_SCHEMA = {
  version: 1,
  objectTypes: [],
  linkTypes: [],
  actionTypes: [],
} as unknown as ParsedSchema;

const ALLOW_ALL_SECURITY: SecurityLayer = {
  async checkPermission() {
    return { allowed: true };
  },
};

const PASS_CEL = {
  async evaluate() {
    return { value: true };
  },
} as unknown as CelEvaluator;

function createAuditWriter(): AuditWriter & { records: unknown[] } {
  const records: unknown[] = [];
  return {
    records,
    async write(record) {
      records.push(record);
    },
  };
}

function createRecordingHttpClient(status: number): HttpClient & {
  calls: Array<{ url: string; body: unknown; headers: Record<string, string> | undefined }>;
} {
  const calls: Array<{ url: string; body: unknown; headers: Record<string, string> | undefined }> =
    [];
  return {
    calls,
    async post(url, body, options): Promise<HttpResponse> {
      calls.push({ url, body, headers: options?.headers });
      return { status };
    },
  };
}

/**
 * A manifest with one webhook. ${...} is escaped for the template literal so
 * the YAML keeps the literal placeholder text.
 */
const HOLD_INVOICE_YAML = `
action: HoldInvoice
version: 1
reversible: false
preconditions: []
effects: []
sideEffects:
  - name: holdInvoice
    type: webhook
    config:
      url: "\${ACTIONS_URL}/actions/HoldInvoice"
      headers:
        Authorization: "Bearer \${ACTIONS_TOKEN}"
        X-Of: "action.id"
      body:
        dn: "invoice.erpName"
        of: "action.id"
        by: "actor.id"
rollback:
  onSideEffectFailure: LOG_AND_CONTINUE
`;

function withPolicy(yaml: string, policy: string): string {
  return yaml.replace('onSideEffectFailure: LOG_AND_CONTINUE', `onSideEffectFailure: ${policy}`);
}

function buildExecutor(httpClient: HttpClient, auditWriter: AuditWriter): ActionExecutor {
  return new ActionExecutor({
    storage: new MemoryStorageProvider(),
    security: ALLOW_ALL_SECURITY,
    cel: PASS_CEL,
    auditWriter,
    sideEffectHandler: new SideEffectExecutor({ httpClient }),
  });
}

const PARAMS = { invoice: { erpName: 'ERP-42' } };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ActionExecutor webhook templating (ct patch 1)', () => {
  beforeEach(() => {
    captured.lines.length = 0;
    vi.stubEnv('WEBHOOK_ENV_ALLOWLIST', 'ACTIONS_TOKEN,ACTIONS_URL');
    vi.stubEnv('ACTIONS_TOKEN', TOKEN_SENTINEL);
    vi.stubEnv('ACTIONS_URL', 'https://actions.trust.test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends the action id that the executor and the audit record carry', async () => {
    const parsed = parseActionManifest(HOLD_INVOICE_YAML);
    expect(parsed.valid).toBe(true);
    const httpClient = createRecordingHttpClient(200);
    const auditWriter = createAuditWriter();

    const result = await buildExecutor(httpClient, auditWriter).execute(
      parsed.manifest!,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(result.success).toBe(true);
    expect(httpClient.calls).toHaveLength(1);
    const body = httpClient.calls[0]!.body as Record<string, unknown>;
    const audit = auditWriter.records[0] as { operation: { actionId: string } };
    expect(body['of']).toBe(result.actionId);
    expect(body['of']).toBe(audit.operation.actionId);
    expect(body['by']).toBe('dr-smith');
    expect(body['dn']).toBe('ERP-42');
  });

  it('resolves the url, the headers and the body for the executing action', async () => {
    const parsed = parseActionManifest(HOLD_INVOICE_YAML);
    const httpClient = createRecordingHttpClient(200);

    await buildExecutor(httpClient, createAuditWriter()).execute(
      parsed.manifest!,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    const call = httpClient.calls[0]!;
    const body = call.body as Record<string, unknown>;
    expect(call.url).toBe('https://actions.trust.test/actions/HoldInvoice');
    expect(call.headers!['Authorization']).toBe(`Bearer ${TOKEN_SENTINEL}`);
    expect(call.headers!['X-Of']).toBe(body['of']);
    expect(typeof body['of']).toBe('string');
  });

  it('sends a param value that looks like a placeholder or reference literally', async () => {
    const parsed = parseActionManifest(`
action: HoldInvoice
version: 1
reversible: false
preconditions: []
effects: []
sideEffects:
  - name: holdInvoice
    type: webhook
    config:
      url: "https://erp.test/hold"
      body:
        a: "params.note"
        b: "params.other"
rollback:
  onSideEffectFailure: LOG_AND_CONTINUE
`);
    const httpClient = createRecordingHttpClient(200);

    await buildExecutor(httpClient, createAuditWriter()).execute(
      parsed.manifest!,
      { note: '${ACTIONS_TOKEN}', other: 'invoice.erpName' },
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(httpClient.calls[0]!.body).toEqual({ a: '${ACTIONS_TOKEN}', b: 'invoice.erpName' });
  });

  it('fails the action, naming the variable and not its value, when a placeholder is not allow-listed', async () => {
    vi.stubEnv('SECRET_X', SECRET_SENTINEL);
    // Built in code: the parser would refuse this placeholder before execution.
    const manifest: ActionManifest = {
      action: 'HoldInvoice',
      version: 1,
      reversible: false,
      preconditions: [],
      effects: [],
      sideEffects: [
        {
          name: 'holdInvoice',
          type: 'webhook',
          config: {
            url: 'https://erp.test/hold',
            headers: { Authorization: 'Bearer ${SECRET_X}' },
            body: {},
          },
        },
      ],
      rollback: { onSideEffectFailure: 'ROLLBACK_ALL' },
    };
    const httpClient = createRecordingHttpClient(200);

    const result = await buildExecutor(httpClient, createAuditWriter()).execute(
      manifest,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(result.success).toBe(false);
    // The caller gets a generic message; the variable name stays in the server log.
    const message = result.errors.map((e) => e.message).join('\n');
    expect(message).toContain('webhook configuration error');
    expect(message).not.toContain('SECRET_X');
    expect(JSON.stringify(result)).not.toContain(SECRET_SENTINEL);
    expect(captured.lines.join('\n')).toContain('SECRET_X');
    expect(captured.lines.join('\n')).not.toContain(SECRET_SENTINEL);
    expect(httpClient.calls).toHaveLength(0);
  });

  it('keeps the token out of the audit record, the action result and the logs', async () => {
    const parsed = parseActionManifest(HOLD_INVOICE_YAML);
    const auditWriter = createAuditWriter();
    const httpClient = createRecordingHttpClient(200);

    const success = await buildExecutor(httpClient, auditWriter).execute(
      parsed.manifest!,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    // The token did reach the wire, so the check below is meaningful.
    expect(httpClient.calls[0]!.headers!['Authorization']).toContain(TOKEN_SENTINEL);
    expect(success.success).toBe(true);
    expect(JSON.stringify(auditWriter.records)).not.toContain(TOKEN_SENTINEL);
    expect(JSON.stringify(success)).not.toContain(TOKEN_SENTINEL);

    // Failing path: a 400 under ROLLBACK_ALL puts the failure into the result.
    const failingParsed = parseActionManifest(withPolicy(HOLD_INVOICE_YAML, 'ROLLBACK_ALL'));
    const failingClient = createRecordingHttpClient(400);
    const failure = await buildExecutor(failingClient, createAuditWriter()).execute(
      failingParsed.manifest!,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(failure.success).toBe(false);
    expect(failingClient.calls).toHaveLength(1);
    expect(JSON.stringify(failure)).not.toContain(TOKEN_SENTINEL);
    expect(captured.lines.join('\n')).not.toContain(TOKEN_SENTINEL);
  });

  it('fails the action under LOG_AND_CONTINUE when a template fails, and logs a warning with no value', async () => {
    vi.stubEnv('SECRET_X', SECRET_SENTINEL);
    // A template failure is deterministic, so the action fails under every policy.
    const manifest: ActionManifest = {
      action: 'HoldInvoice',
      version: 1,
      reversible: false,
      preconditions: [],
      effects: [],
      sideEffects: [
        {
          name: 'holdInvoice',
          type: 'webhook',
          config: {
            url: 'https://erp.test/hold',
            headers: { Authorization: 'Bearer ${SECRET_X}' },
            body: {},
          },
        },
      ],
      rollback: { onSideEffectFailure: 'LOG_AND_CONTINUE' },
    };
    const httpClient = createRecordingHttpClient(200);

    const result = await buildExecutor(httpClient, createAuditWriter()).execute(
      manifest,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message).join('\n')).toContain('webhook configuration error');
    expect(result.errors.map((e) => e.message).join('\n')).not.toContain('SECRET_X');
    expect(httpClient.calls).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(SECRET_SENTINEL);
    const logged = captured.lines.join('\n');
    expect(logged).toContain('holdInvoice');
    expect(logged).toContain(result.actionId);
    expect(logged).not.toContain(SECRET_SENTINEL);
  });

  it.each(['LOG_AND_CONTINUE', 'ROLLBACK_ALL'])(
    'keeps the url secret and the token out of every record when the transport throws (%s)',
    async (policy) => {
      vi.stubEnv('ACTIONS_URL', `https://actions.trust.test/hook/${URL_SECRET}`);
      // One attempt, so no backoff delay is needed.
      const yaml = withPolicy(HOLD_INVOICE_YAML, policy).replace(
        '    type: webhook\n',
        '    type: webhook\n    retries: 1\n',
      );
      const parsed = parseActionManifest(yaml);
      expect(parsed.valid).toBe(true);
      // Mirrors undici: the error text carries the full URL and the headers.
      const httpClient: HttpClient = {
        async post(url, _body, options): Promise<HttpResponse> {
          throw Object.assign(
            new TypeError(
              `Request cannot be constructed from a URL that includes credentials: ${url} ${JSON.stringify(options?.headers)}`,
            ),
            { code: 'ERR_INVALID_URL' },
          );
        },
      };
      const auditWriter = createAuditWriter();

      const result = await buildExecutor(httpClient, auditWriter).execute(
        parsed.manifest!,
        PARAMS,
        ACTOR,
        ACTION_CTX,
        EMPTY_SCHEMA,
      );

      const logged = captured.lines.join('\n');
      expect(logged).toContain('ERR_INVALID_URL');
      for (const secret of [URL_SECRET, TOKEN_SENTINEL]) {
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(JSON.stringify(auditWriter.records)).not.toContain(secret);
        expect(logged).not.toContain(secret);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Preflight and caller-error hygiene (ct patch 1 follow-ups)
// ---------------------------------------------------------------------------

/** Two webhooks; the second takes the given config. Built in code (the parser refuses some of these). */
function twoWebhooks(second: Record<string, unknown>): ActionManifest {
  return {
    action: 'HoldInvoice',
    version: 1,
    reversible: false,
    preconditions: [],
    effects: [],
    sideEffects: [
      {
        name: 'first',
        type: 'webhook',
        config: { url: 'https://erp.test/first', body: { of: 'action.id' } },
      },
      {
        name: 'second',
        type: 'webhook',
        config: { url: 'https://erp.test/second', body: {}, ...second },
      },
    ],
    rollback: { onSideEffectFailure: 'LOG_AND_CONTINUE' },
  };
}

describe('webhook preflight and caller-error hygiene (ct patch 1 follow-ups)', () => {
  beforeEach(() => {
    captured.lines.length = 0;
    vi.stubEnv('WEBHOOK_ENV_ALLOWLIST', 'ACTIONS_TOKEN,ACTIONS_URL');
    vi.stubEnv('ACTIONS_TOKEN', TOKEN_SENTINEL);
    vi.stubEnv('ACTIONS_URL', 'https://actions.trust.test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['an unlisted variable', 'NOT_LISTED', 'Bearer ${NOT_LISTED}'],
    ['an allow-listed variable that is not set', 'UNSET_LISTED', 'Bearer ${UNSET_LISTED}'],
  ])(
    'refuses the action before anything commits or sends, when a later webhook names %s',
    async (_label, name, headerValue) => {
      vi.stubEnv('NOT_LISTED', SECRET_SENTINEL);
      vi.stubEnv('WEBHOOK_ENV_ALLOWLIST', 'ACTIONS_TOKEN,ACTIONS_URL,UNSET_LISTED');
      const httpClient = createRecordingHttpClient(200);
      const auditWriter = createAuditWriter();
      const storage = new MemoryStorageProvider();
      const begin = vi.spyOn(storage, 'beginTransaction');
      const executor = new ActionExecutor({
        storage,
        security: ALLOW_ALL_SECURITY,
        cel: PASS_CEL,
        auditWriter,
        sideEffectHandler: new SideEffectExecutor({ httpClient }),
      });

      const result = await executor.execute(
        twoWebhooks({ headers: { Authorization: headerValue } }),
        PARAMS,
        ACTOR,
        ACTION_CTX,
        EMPTY_SCHEMA,
      );

      expect(result.success).toBe(false);
      expect(begin).not.toHaveBeenCalled();
      expect(httpClient.calls).toHaveLength(0);
      expect(auditWriter.records).toHaveLength(1);
      expect((auditWriter.records[0] as { detail: { result: string } }).detail.result).toBe(
        'denied',
      );
      const message = result.errors.map((e) => e.message).join('\n');
      expect(message).toContain('webhook configuration error');
      expect(message).not.toContain(name);
      expect(JSON.stringify(result)).not.toContain(SECRET_SENTINEL);
      expect(JSON.stringify(auditWriter.records)).not.toContain(SECRET_SENTINEL);
      expect(captured.lines.join('\n')).toContain(name);
      expect(captured.lines.join('\n')).not.toContain(SECRET_SENTINEL);
    },
  );

  it('sends a valid two-webhook action unchanged', async () => {
    const httpClient = createRecordingHttpClient(200);
    const auditWriter = createAuditWriter();

    const result = await buildExecutor(httpClient, auditWriter).execute(
      twoWebhooks({ headers: { Authorization: 'Bearer ${ACTIONS_TOKEN}' } }),
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(result.success).toBe(true);
    expect(httpClient.calls.map((c) => c.url)).toEqual([
      'https://erp.test/first',
      'https://erp.test/second',
    ]);
    expect(httpClient.calls[1]!.headers!['Authorization']).toBe(`Bearer ${TOKEN_SENTINEL}`);
    expect(auditWriter.records).toHaveLength(1);
    expect((auditWriter.records[0] as { detail: { result: string } }).detail.result).toBe(
      'success',
    );
  });

  it('sends a URL segment that looks like a dot-path reference literally', async () => {
    const url = 'https://erp.test/v1/params.x/invoice.erpName/hold';
    const manifest: ActionManifest = {
      action: 'HoldInvoice',
      version: 1,
      reversible: false,
      preconditions: [],
      effects: [],
      sideEffects: [{ name: 'literalUrl', type: 'webhook', config: { url, body: {} } }],
      rollback: { onSideEffectFailure: 'LOG_AND_CONTINUE' },
    };
    const httpClient = createRecordingHttpClient(200);

    const result = await buildExecutor(httpClient, createAuditWriter()).execute(
      manifest,
      PARAMS,
      ACTOR,
      ACTION_CTX,
      EMPTY_SCHEMA,
    );

    expect(result.success).toBe(true);
    expect(httpClient.calls).toHaveLength(1);
    expect(httpClient.calls[0]!.url).toBe(url);
  });
});
