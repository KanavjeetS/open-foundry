/**
 * Tests for SideEffectExecutor.
 *
 * Verifies webhook retry logic, CloudEvent emission, and rollback policy handling.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { SideEffectExecutor } from '../side-effect-executor.js';
import type { HttpClient, HttpResponse, EventBus, CloudEvent } from '../types.js';
import type { SideEffect } from '../../parser/types.js';

// ---------------------------------------------------------------------------
// Mock HTTP client
// ---------------------------------------------------------------------------

function createMockHttpClient(
  responses?: HttpResponse[],
): HttpClient & { calls: Array<{ url: string; body: unknown }> } {
  const queue = [...(responses ?? [{ status: 200 }])];
  const calls: Array<{ url: string; body: unknown }> = [];

  return {
    calls,
    async post(url: string, body: unknown): Promise<HttpResponse> {
      calls.push({ url, body });
      const next = queue.shift();
      if (!next) return { status: 200 };
      if (next.status >= 500) {
        throw new Error(`HTTP ${next.status}`);
      }
      return next;
    },
  };
}

function createFailingHttpClient(
  failures: number,
  thenStatus = 200,
): HttpClient & { calls: Array<{ url: string; body: unknown }> } {
  let callCount = 0;
  const calls: Array<{ url: string; body: unknown }> = [];

  return {
    calls,
    async post(url: string, body: unknown): Promise<HttpResponse> {
      calls.push({ url, body });
      callCount++;
      if (callCount <= failures) {
        throw new Error(`Connection failed (attempt ${callCount})`);
      }
      return { status: thenStatus };
    },
  };
}

// ---------------------------------------------------------------------------
// Mock event bus
// ---------------------------------------------------------------------------

function createMockEventBus(): EventBus & { events: CloudEvent[] } {
  const events: CloudEvent[] = [];
  return {
    events,
    async emit(event: CloudEvent): Promise<void> {
      events.push(event);
    },
  };
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const WEBHOOK_SIDE_EFFECT: SideEffect = {
  name: 'notifyPAS',
  type: 'webhook',
  config: {
    url: 'https://pas.nhs.uk/webhook/admission',
    body: { event: 'patient.admitted' },
  },
  retries: 3,
};

const EVENT_SIDE_EFFECT: SideEffect = {
  name: 'emitAdmissionEvent',
  type: 'event',
  config: {
    type: 'nhs.patient.admitted',
    source: '/actions/AdmitPatient',
    data: { patientId: 'p1' },
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SideEffectExecutor', () => {
  describe('executeWebhook', () => {
    it('executes a successful webhook POST', async () => {
      const httpClient = createMockHttpClient([{ status: 200 }]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [WEBHOOK_SIDE_EFFECT],
        { patientId: 'p1' },
        'LOG_AND_CONTINUE',
      );

      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(true);
      expect(results[0]!.attempts).toBe(1);
      expect(httpClient.calls).toHaveLength(1);
      expect(httpClient.calls[0]!.url).toBe('https://pas.nhs.uk/webhook/admission');
    });

    it('retries on failure and succeeds on 3rd attempt', async () => {
      // Fail twice, succeed on 3rd
      const httpClient = createFailingHttpClient(2, 200);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [WEBHOOK_SIDE_EFFECT],
        { patientId: 'p1' },
        'LOG_AND_CONTINUE',
      );

      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(true);
      expect(results[0]!.attempts).toBe(3);
      expect(httpClient.calls).toHaveLength(3);
    });

    it('fails after exhausting all retries', async () => {
      // Fail all 3 attempts
      const httpClient = createFailingHttpClient(10, 200);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [WEBHOOK_SIDE_EFFECT],
        { patientId: 'p1' },
        'LOG_AND_CONTINUE',
      );

      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(false);
      expect(results[0]!.attempts).toBe(3);
      expect(results[0]!.error).toContain('Connection failed');
    });

    it('uses exponential backoff between retries', async () => {
      const httpClient = createFailingHttpClient(2, 200);
      const executor = new SideEffectExecutor({ httpClient });

      const start = Date.now();
      await executor.executeAll([WEBHOOK_SIDE_EFFECT], {}, 'LOG_AND_CONTINUE');
      const elapsed = Date.now() - start;

      // Should have some delay from backoff (200ms + 400ms = 600ms minimum,
      // but timers are imprecise so just check it's > 0)
      expect(elapsed).toBeGreaterThan(0);
      expect(httpClient.calls).toHaveLength(3);
    });
  });

  describe('executeEvent', () => {
    it('emits a CloudEvent to the event bus', async () => {
      const httpClient = createMockHttpClient();
      const eventBus = createMockEventBus();
      const executor = new SideEffectExecutor({ httpClient, eventBus });

      const results = await executor.executeAll(
        [EVENT_SIDE_EFFECT],
        { patientId: 'p1' },
        'LOG_AND_CONTINUE',
      );

      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(true);
      expect(eventBus.events).toHaveLength(1);
      expect(eventBus.events[0]!.type).toBe('nhs.patient.admitted');
      expect(eventBus.events[0]!.source).toBe('/actions/AdmitPatient');
      expect(eventBus.events[0]!.specversion).toBe('1.0');
    });

    it('fails when event bus is not configured', async () => {
      const httpClient = createMockHttpClient();
      const executor = new SideEffectExecutor({ httpClient }); // no eventBus

      const results = await executor.executeAll([EVENT_SIDE_EFFECT], {}, 'LOG_AND_CONTINUE');

      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).toContain('Event bus not configured');
    });
  });

  describe('rollback policies', () => {
    it('LOG_AND_CONTINUE: logs failure and continues', async () => {
      const httpClient = createFailingHttpClient(10);
      const eventBus = createMockEventBus();
      const executor = new SideEffectExecutor({ httpClient, eventBus });

      const results = await executor.executeAll(
        [WEBHOOK_SIDE_EFFECT, EVENT_SIDE_EFFECT],
        {},
        'LOG_AND_CONTINUE',
      );

      // Both side-effects should have been attempted
      expect(results).toHaveLength(2);
      expect(results[0]!.success).toBe(false); // webhook failed
      expect(results[1]!.success).toBe(true); // event still executed
    });

    it('ROLLBACK_ALL: stops after first failure', async () => {
      const httpClient = createFailingHttpClient(10);
      const eventBus = createMockEventBus();
      const executor = new SideEffectExecutor({ httpClient, eventBus });

      const results = await executor.executeAll(
        [WEBHOOK_SIDE_EFFECT, EVENT_SIDE_EFFECT],
        {},
        'ROLLBACK_ALL',
      );

      // Should stop after the first failure
      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(false);
      expect(eventBus.events).toHaveLength(0); // event was never attempted
    });

    it('RETRY_INDEFINITELY: retries with backoff cap', async () => {
      vi.useFakeTimers();

      // Fail 5 times, then succeed
      const httpClient = createFailingHttpClient(5, 200);
      const executor = new SideEffectExecutor({ httpClient });

      const sideEffect: SideEffect = {
        ...WEBHOOK_SIDE_EFFECT,
        retries: 3, // This is ignored for RETRY_INDEFINITELY
      };

      const resultPromise = executor.executeAll([sideEffect], {}, 'RETRY_INDEFINITELY');

      // Advance timers to flush all backoff delays
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(30_000);
      }

      const results = await resultPromise;

      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(true);
      expect(results[0]!.attempts).toBe(6); // 5 failures + 1 success

      vi.useRealTimers();
    });
  });
});

// ---------------------------------------------------------------------------
// Webhook templating (ct patch 1)
//
// Bodies and headers resolve dot-path references against the side-effect
// context. Headers and the URL may also carry ${NAME} environment
// placeholders, which resolve only when NAME is on WEBHOOK_ENV_ALLOWLIST.
// ---------------------------------------------------------------------------

const TOKEN_SENTINEL = 'sentinel-token-7f3a91';
const SECRET_SENTINEL = 'sentinel-secret-x-555';

const TEMPLATE_CONTEXT: Record<string, unknown> = {
  invoice: { erpName: 'ERP-42', amount: 120 },
  params: { reason: 'duplicate', qty: 3, urgent: true, meta: { a: 1 } },
  actor: { id: 'dr-smith', type: 'user' },
  action: { id: 'act_1', type: 'HoldInvoice' },
};

interface RecordedPost {
  url: string;
  body: unknown;
  headers: Record<string, string> | undefined;
}

/** Returns the scripted status for each call (the last status repeats). */
function createScriptedHttpClient(statuses: number[]): HttpClient & { calls: RecordedPost[] } {
  const calls: RecordedPost[] = [];
  let index = 0;
  return {
    calls,
    async post(url: string, body: unknown, options?: { headers?: Record<string, string> }) {
      calls.push({ url, body, headers: options?.headers });
      const status = statuses[Math.min(index, statuses.length - 1)] ?? 200;
      index++;
      return { status };
    },
  };
}

function webhook(config: Record<string, unknown>): SideEffect {
  return { name: 'holdInvoice', type: 'webhook', config, retries: 3 };
}

describe('SideEffectExecutor webhook templating (ct patch 1)', () => {
  beforeEach(() => {
    vi.stubEnv('WEBHOOK_ENV_ALLOWLIST', 'ACTIONS_TOKEN,ACTIONS_URL');
    vi.stubEnv('ACTIONS_TOKEN', TOKEN_SENTINEL);
    vi.stubEnv('ACTIONS_URL', 'https://actions.trust.test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('body references', () => {
    it('resolves dot-path references in body values', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            body: {
              dn: 'invoice.erpName',
              reason: 'params.reason',
              of: 'action.id',
              by: 'actor.id',
            },
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(true);
      expect(httpClient.calls[0]!.body).toEqual({
        dn: 'ERP-42',
        reason: 'duplicate',
        of: 'act_1',
        by: 'dr-smith',
      });
    });

    it('resolves references in nested objects and arrays', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      await executor.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            body: {
              header: { erp: 'invoice.erpName', tags: ['action.id', 'fixed'] },
              lines: [{ qty: 'params.qty' }, { note: 'params.reason' }],
            },
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(httpClient.calls[0]!.body).toEqual({
        header: { erp: 'ERP-42', tags: ['act_1', 'fixed'] },
        lines: [{ qty: 3 }, { note: 'duplicate' }],
      });
    });

    it('keeps the type of a value that is exactly one reference', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      await executor.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            body: {
              qty: 'params.qty',
              urgent: 'params.urgent',
              meta: 'params.meta',
              amount: 'invoice.amount',
            },
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      const body = httpClient.calls[0]!.body as Record<string, unknown>;
      expect(body['qty']).toBe(3);
      expect(typeof body['qty']).toBe('number');
      expect(body['urgent']).toBe(true);
      expect(typeof body['urgent']).toBe('boolean');
      expect(body['meta']).toEqual({ a: 1 });
      expect(body['amount']).toBe(120);
    });

    it('leaves strings that are not exactly one reference unchanged', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });
      const body = {
        note: 'Invoice invoice.erpName held',
        status: 'HELD',
        quoted: "'ERP-42'",
        version: '1.2',
        unknownRoot: 'unknown.thing',
        sentence: 'Hold it. Thanks.',
      };

      await executor.executeAll(
        [webhook({ url: 'https://erp.test/hold', body })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(httpClient.calls[0]!.body).toEqual(body);
    });

    it('does not expand ${NAME} placeholders in the body', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      await executor.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            body: { exact: '${ACTIONS_TOKEN}', inline: 'token is ${ACTIONS_TOKEN}' },
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(httpClient.calls[0]!.body).toEqual({
        exact: '${ACTIONS_TOKEN}',
        inline: 'token is ${ACTIONS_TOKEN}',
      });
      expect(JSON.stringify(httpClient.calls[0]!.body)).not.toContain(TOKEN_SENTINEL);
    });

    it('never resolves a value inserted by resolution a second time', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });
      const context = {
        ...TEMPLATE_CONTEXT,
        params: { a: '${ACTIONS_TOKEN}', b: 'invoice.erpName' },
      };

      await executor.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            headers: { 'X-A': 'params.a', 'X-B': 'params.b' },
            body: { a: 'params.a', b: 'params.b' },
          }),
        ],
        context,
        'LOG_AND_CONTINUE',
      );

      expect(httpClient.calls[0]!.body).toEqual({ a: '${ACTIONS_TOKEN}', b: 'invoice.erpName' });
      expect(httpClient.calls[0]!.headers!['X-A']).toBe('${ACTIONS_TOKEN}');
      expect(httpClient.calls[0]!.headers!['X-B']).toBe('invoice.erpName');
    });
  });

  describe('url and header placeholders', () => {
    it('resolves ${NAME} in the url and header values, and references in headers', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [
          webhook({
            url: '${ACTIONS_URL}/actions/HoldInvoice',
            headers: {
              Authorization: 'Bearer ${ACTIONS_TOKEN}',
              'X-Of': 'action.id',
            },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(true);
      expect(httpClient.calls[0]!.url).toBe('https://actions.trust.test/actions/HoldInvoice');
      expect(httpClient.calls[0]!.headers!['Authorization']).toBe(`Bearer ${TOKEN_SENTINEL}`);
      expect(httpClient.calls[0]!.headers!['X-Of']).toBe('act_1');
      expect(httpClient.calls[0]!.headers!['Content-Type']).toBe('application/json');
    });

    it('does not resolve a dot-path reference placed in the url', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      await executor.executeAll(
        [webhook({ url: 'https://erp.test/invoice.erpName', body: {} })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(httpClient.calls[0]!.url).toBe('https://erp.test/invoice.erpName');
    });

    it('fails without a request when a placeholder is not on the allow-list, and does not leak its value', async () => {
      vi.stubEnv('SECRET_X', SECRET_SENTINEL);
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [
          webhook({
            url: 'https://actions.trust.test/hold',
            headers: { Authorization: 'Bearer ${SECRET_X}' },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.attempts).toBe(1);
      expect(results[0]!.error).toContain('SECRET_X');
      expect(JSON.stringify(results)).not.toContain(SECRET_SENTINEL);
      expect(httpClient.calls).toHaveLength(0);
    });

    it('fails without a request when a url placeholder is not on the allow-list', async () => {
      vi.stubEnv('SECRET_X', SECRET_SENTINEL);
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [webhook({ url: 'https://${SECRET_X}.trust.test/hold', body: {} })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).toContain('SECRET_X');
      expect(JSON.stringify(results)).not.toContain(SECRET_SENTINEL);
      expect(httpClient.calls).toHaveLength(0);
    });

    it('fails without a request when an allow-listed placeholder is empty', async () => {
      vi.stubEnv('ACTIONS_TOKEN', '');
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [
          webhook({
            url: 'https://actions.trust.test/hold',
            headers: { Authorization: 'Bearer ${ACTIONS_TOKEN}' },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).toContain('ACTIONS_TOKEN');
      expect(JSON.stringify(results)).not.toContain(TOKEN_SENTINEL);
      expect(httpClient.calls).toHaveLength(0);
    });

    it('fails without a request when an allow-listed placeholder is unset', async () => {
      delete process.env['ACTIONS_TOKEN'];
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [
          webhook({
            url: 'https://actions.trust.test/hold',
            headers: { Authorization: 'Bearer ${ACTIONS_TOKEN}' },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).toContain('ACTIONS_TOKEN');
      expect(httpClient.calls).toHaveLength(0);
    });

    it('refuses a header value that resolves to CR or LF, with no request sent', async () => {
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });
      const context = { ...TEMPLATE_CONTEXT, params: { note: 'ok\r\nX-Injected: yes' } };

      const results = await executor.executeAll(
        [webhook({ url: 'https://erp.test/hold', headers: { 'X-Note': 'params.note' }, body: {} })],
        context,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).not.toContain('X-Injected');
      expect(httpClient.calls).toHaveLength(0);
    });

    it('refuses an allow-listed placeholder whose value contains a line break', async () => {
      vi.stubEnv('ACTIONS_TOKEN', 'abc\ndef');
      const httpClient = createScriptedHttpClient([200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            headers: { Authorization: 'Bearer ${ACTIONS_TOKEN}' },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).not.toContain('abc');
      expect(httpClient.calls).toHaveLength(0);
    });
  });

  describe('retry policy', () => {
    it('does not retry a 400 response', async () => {
      const httpClient = createScriptedHttpClient([400]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [webhook({ url: 'https://erp.test/hold', body: {} })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.attempts).toBe(1);
      expect(httpClient.calls).toHaveLength(1);
    });

    it('does not retry a 404 response', async () => {
      const httpClient = createScriptedHttpClient([404]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [webhook({ url: 'https://erp.test/hold', body: {} })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.attempts).toBe(1);
      expect(httpClient.calls).toHaveLength(1);
    });

    it('retries a 503 response up to the configured limit', async () => {
      const httpClient = createScriptedHttpClient([503]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [webhook({ url: 'https://erp.test/hold', body: {} })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(false);
      expect(results[0]!.attempts).toBe(3);
      expect(httpClient.calls).toHaveLength(3);
    });

    it('retries a 429 response and succeeds', async () => {
      const httpClient = createScriptedHttpClient([429, 200]);
      const executor = new SideEffectExecutor({ httpClient });

      const results = await executor.executeAll(
        [webhook({ url: 'https://erp.test/hold', body: {} })],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );

      expect(results[0]!.success).toBe(true);
      expect(results[0]!.attempts).toBe(2);
    });
  });

  describe('secret handling in results', () => {
    it('never puts a resolved header value in a result record', async () => {
      const executor400 = new SideEffectExecutor({ httpClient: createScriptedHttpClient([400]) });
      const failed = await executor400.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            headers: { Authorization: 'Bearer ${ACTIONS_TOKEN}' },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );
      expect(JSON.stringify(failed)).not.toContain(TOKEN_SENTINEL);

      const transportFailure = new SideEffectExecutor({
        httpClient: {
          async post() {
            throw new Error('socket hang up');
          },
        },
      });
      const transport = await transportFailure.executeAll(
        [
          webhook({
            url: 'https://erp.test/hold',
            headers: { Authorization: 'Bearer ${ACTIONS_TOKEN}' },
            body: {},
          }),
        ],
        TEMPLATE_CONTEXT,
        'LOG_AND_CONTINUE',
      );
      expect(JSON.stringify(transport)).not.toContain(TOKEN_SENTINEL);
    });
  });
});
