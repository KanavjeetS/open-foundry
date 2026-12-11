/**
 * Tests for the webhook HTTP client used by SideEffectExecutor (ct patch 1 review).
 */

import { describe, it, expect, vi } from 'vitest';

import { createWebhookHttpClient } from '../webhook-http-client.js';

interface RecordedFetch {
  url: string;
  init: RequestInit;
}

/** A fetch stand-in that answers with the given status and records each call. */
function recordingFetch(status: number): { fetch: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetch: fake, calls };
}

describe('createWebhookHttpClient', () => {
  it('asks fetch not to follow redirects', async () => {
    const { fetch, calls } = recordingFetch(200);
    await createWebhookHttpClient(fetch).post('https://erp.test/hold', {}, {});

    expect(calls[0]!.init.redirect).toBe('manual');
  });

  it('returns a 3xx answer as its status, without following it', async () => {
    const { fetch, calls } = recordingFetch(302);
    const response = await createWebhookHttpClient(fetch).post('https://erp.test/hold', {}, {});

    expect(response.status).toBe(302);
    expect(calls).toHaveLength(1);
  });

  it('sends the manifest content-type in place of the default, without a second header', async () => {
    const { fetch, calls } = recordingFetch(200);
    await createWebhookHttpClient(fetch).post(
      'https://erp.test/hold',
      {},
      { headers: { 'content-type': 'text/plain' } },
    );

    const headers = calls[0]!.init.headers as Record<string, string>;
    const contentTypes = Object.entries(headers).filter(
      ([name]) => name.toLowerCase() === 'content-type',
    );
    expect(contentTypes).toEqual([['content-type', 'text/plain']]);
  });

  it('sends application/json when no content-type is given', async () => {
    const { fetch, calls } = recordingFetch(200);
    await createWebhookHttpClient(fetch).post('https://erp.test/hold', {}, {});

    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('cancels a response body it did not read, so the connection is released', async () => {
    const cancel = vi.fn(async () => undefined);
    const fake = (async () => ({
      status: 200,
      body: { cancel, locked: false },
      bodyUsed: false,
    })) as unknown as typeof fetch;

    const response = await createWebhookHttpClient(fake).post('https://erp.test/hold', {}, {});

    expect(response.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('does not cancel a body that was already read or is locked', async () => {
    const cancelUsed = vi.fn(async () => undefined);
    const usedFetch = (async () => ({
      status: 200,
      body: { cancel: cancelUsed, locked: false },
      bodyUsed: true,
    })) as unknown as typeof fetch;
    await createWebhookHttpClient(usedFetch).post('https://erp.test/hold', {}, {});
    expect(cancelUsed).not.toHaveBeenCalled();

    const cancelLocked = vi.fn(async () => undefined);
    const lockedFetch = (async () => ({
      status: 200,
      body: { cancel: cancelLocked, locked: true },
      bodyUsed: false,
    })) as unknown as typeof fetch;
    await createWebhookHttpClient(lockedFetch).post('https://erp.test/hold', {}, {});
    expect(cancelLocked).not.toHaveBeenCalled();
  });

  it('returns the status when there is no body, or when cancelling it fails', async () => {
    const noBody = (async () => ({
      status: 204,
      body: null,
      bodyUsed: false,
    })) as unknown as typeof fetch;
    await expect(
      createWebhookHttpClient(noBody).post('https://erp.test/hold', {}, {}),
    ).resolves.toEqual({
      status: 204,
    });

    const failing = (async () => ({
      status: 200,
      body: {
        locked: false,
        cancel: () => Promise.reject(new Error('stream already errored')),
      },
      bodyUsed: false,
    })) as unknown as typeof fetch;
    await expect(
      createWebhookHttpClient(failing).post('https://erp.test/hold', {}, {}),
    ).resolves.toEqual({
      status: 200,
    });
  });

  it('aborts a request that outlasts its timeout', async () => {
    const hanging = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      })) as unknown as typeof fetch;

    await expect(
      createWebhookHttpClient(hanging).post('https://erp.test/hold', {}, { timeoutMs: 10 }),
    ).rejects.toThrow();
  });
});
