/**
 * Parse-time validation of webhook templates (ct patch 1).
 *
 * A webhook URL may hold only literal text and allow-listed ${NAME}
 * placeholders. Headers may hold ${NAME} and dot-path references. Bodies
 * may hold dot-path references only; ${...} in a body is literal text.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { parseActionManifest } from '../index.js';

/** Builds a manifest whose only side-effect is a webhook with the given config lines. */
function manifestWithWebhook(configYaml: string): string {
  const indented = configYaml
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
  return `action: HoldInvoice
version: 1
reversible: false
preconditions: []
effects: []
sideEffects:
  - name: holdInvoice
    type: webhook
    config:
${indented}
rollback:
  onSideEffectFailure: LOG_AND_CONTINUE
`;
}

describe('webhook template validation at parse time (ct patch 1)', () => {
  beforeEach(() => {
    vi.stubEnv('WEBHOOK_ENV_ALLOWLIST', 'ACTIONS_TOKEN, ACTIONS_URL');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts allow-listed placeholders in url and headers, and references in headers and body', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "\${ACTIONS_URL}/actions/HoldInvoice"
headers:
  Authorization: "Bearer \${ACTIONS_TOKEN}"
  X-Of: "action.id"
body:
  dn: "invoice.erpName"
  reason: "params.reason"
  literal: "\${SECRET_X}"`),
    );

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    const config = result.manifest!.sideEffects[0]!.config;
    // The manifest keeps the template; values are filled in at execution time.
    expect(config['url']).toBe('${ACTIONS_URL}/actions/HoldInvoice');
    expect((config['headers'] as Record<string, string>)['Authorization']).toBe(
      'Bearer ${ACTIONS_TOKEN}',
    );
  });

  it('refuses a url placeholder that is not on WEBHOOK_ENV_ALLOWLIST, naming the variable', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "\${SECRET_X}/actions/HoldInvoice"`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'WEBHOOK_ENV_NOT_ALLOWED')).toBe(true);
    expect(result.errors.map((e) => e.message).join('\n')).toContain('SECRET_X');
  });

  it('refuses a header placeholder that is not on WEBHOOK_ENV_ALLOWLIST', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://erp.test/hold"
headers:
  Authorization: "Bearer \${SECRET_X}"`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.message).join('\n')).toContain('SECRET_X');
  });

  it('refuses every placeholder when WEBHOOK_ENV_ALLOWLIST is empty', () => {
    vi.stubEnv('WEBHOOK_ENV_ALLOWLIST', '');
    const result = parseActionManifest(manifestWithWebhook(`url: "\${ACTIONS_URL}/hold"`));

    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.message).join('\n')).toContain('ACTIONS_URL');
  });

  it('refuses a url that contains a params reference', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://erp.test/params.target"`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'WEBHOOK_URL_REFERENCE')).toBe(true);
    expect(result.errors.map((e) => e.message).join('\n')).toMatch(/params\.target/);
  });

  it('refuses a url that contains an object reference used elsewhere in the manifest', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://erp.test/invoice.erpName"
body:
  dn: "invoice.erpName"`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'WEBHOOK_URL_REFERENCE')).toBe(true);
  });

  it.each(['actor.id', 'action.id', 'params.reason'])(
    'refuses a url that contains the reference %s',
    (reference) => {
      const result = parseActionManifest(
        manifestWithWebhook(`url: "https://erp.test/${reference}"`),
      );

      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.code === 'WEBHOOK_URL_REFERENCE')).toBe(true);
    },
  );

  it('does not mistake a plain host name for a reference', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://pas.nhs.uk/webhook/admission"`),
    );

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('refuses a malformed placeholder in the url', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://erp.test/\${ACTIONS-URL}"`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'WEBHOOK_TEMPLATE_SYNTAX')).toBe(true);
  });

  it('refuses a webhook with no url', () => {
    const result = parseActionManifest(manifestWithWebhook(`body:\n  dn: "invoice.erpName"`));

    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.message).join('\n')).toMatch(/url/);
  });

  it('refuses a header name that is not a valid HTTP token', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://erp.test/hold"
headers:
  "X Bad": "value"`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'WEBHOOK_HEADER_INVALID')).toBe(true);
  });

  it('refuses a header value that is not a string', () => {
    const result = parseActionManifest(
      manifestWithWebhook(`url: "https://erp.test/hold"
headers:
  X-Count: 5`),
    );

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'WEBHOOK_HEADER_INVALID')).toBe(true);
  });
});
