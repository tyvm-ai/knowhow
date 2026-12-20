import { setTimeout as sleep } from 'node:timers/promises';
import type { RetryOptions } from './types';

// SDKs often hide the socket error behind APIConnectionError -> fetch -> cause.
export function isConnectionFailure(error: unknown): boolean {
  let e: any = error;
  let match = false;
  for (let depth = 0; e && depth < 6; depth++, e = e.cause) {
    if (e.status || e.statusCode || e.response?.status || e.name === 'AbortError' ||
        /CERT|TLS|SSL|SELF_SIGNED/.test(e.code ?? '')) return false;
    if (/^(ECONNRESET|ECONNREFUSED|ENETDOWN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/.test(e.code) ||
        e.name === 'APIConnectionError' || /^(connection error|fetch failed|socket hang up|network error)\.?$/i.test(e.message ?? e)) match = true;
  }
  return match;
}

/** Retry only a pending model request, never the surrounding tool loop. */
export async function retryConnection<T>(request: () => Promise<T>, options: RetryOptions,
  notify: (message: string) => void): Promise<T> {
  const limit = options.maxRetries ?? 8;
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      const result = await request();
      if (attempt) notify('Model request succeeded after reconnecting.');
      return result;
    } catch (error) {
      if (attempt >= limit || options.signal?.aborted || !isConnectionFailure(error)) throw error;
      const delay = Math.min(10000, (options.backoffMs ?? 1000) * 2 ** attempt);
      notify(`Connection lost. Retrying model request in ${delay / 1000}s (${attempt + 1}/${limit}).`);
      await sleep(delay, undefined, { signal: options.signal });
    }
  }
}
