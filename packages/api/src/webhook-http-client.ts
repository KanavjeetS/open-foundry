/**
 * HTTP client for webhook side-effects (ct patch 1 review).
 *
 * Redirects are not followed: a 3xx answer comes back as its status, and
 * SideEffectExecutor reports it as a failure. Following one would re-send the
 * request, headers included, to a host the manifest did not name.
 *
 * The executor sets the headers, including a Content-Type, and matches names
 * case-insensitively. A default Content-Type is added here only when the
 * caller did not send one.
 */

import type { HttpClient } from '@openfoundry/actions';

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Releases a response body that nobody reads, so the connection is not held
 * open. A failed cancel changes nothing: the status is already read, and the
 * caller's result and retry decision stay the same.
 */
async function releaseBody(resp: Response): Promise<void> {
  if (!resp.body || resp.bodyUsed || resp.body.locked) return;
  try {
    await resp.body.cancel();
  } catch {
    // Ignored on purpose; see above.
  }
}

export function createWebhookHttpClient(fetchImpl: typeof fetch = fetch): HttpClient {
  return {
    async post(url, body, options) {
      const headers: Record<string, string> = { ...options?.headers };
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
      try {
        const resp = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'manual',
          signal: controller.signal,
        });
        const status = resp.status;
        await releaseBody(resp);
        return { status };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
