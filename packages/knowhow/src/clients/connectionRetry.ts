import { setTimeout as sleep } from 'node:timers/promises';
import { appendFile, existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { RetryOptions } from './types';

// Opt-in, time-limited local diagnostics include sanitized cause messages.
function trace(id: string, attempt: number, event: string, details: object) {
  try {
    const dir = '.knowhow/network';
    if (!existsSync(`${dir}/until`)) return;
    const until = Number(readFileSync(`${dir}/until`, 'utf8'));
    if (!Number.isFinite(until) || until <= Date.now()) return;
    const row = { at: new Date(), id, attempt, event, pid: process.pid, ...details };
    appendFile(`${dir}/requests.jsonl`, JSON.stringify(row) + '\n', { mode: 0o600 }, () => {});
  } catch {
    // Diagnostics must never affect retry behavior.
  }
}

// Keep the original SDK error and stack. Persist only bounded diagnostic fields,
// never the raw fetch cause (which may contain URLs or credentials).
type Failure = { code?: string; retries: number; reason: 'exhausted' | 'aborted' | 'not retryable';
  traceId: string; blocker?: string };
const failures = new WeakMap<object, Failure>();

function errorKind(name: unknown) {
  return typeof name === 'string' && /^(?:APIConnection(?:Timeout)?Error|AbortError|TimeoutError|TypeError|DOMException|FetchError|AggregateError|SocketError|Error)$/.test(name) ? name : 'other';
}

// Error codes, syscalls and OpenSSL fields are constant identifiers, not user data.
// OpenSSL 3 codes can contain '/', e.g. ERR_SSL_SSL/TLS_ALERT_BAD_RECORD_MAC.
function ident(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'string' && /^[A-Za-z0-9_./ :-]{1,120}$/.test(value) ? value : undefined;
}

/** Keep the error text (it names the real TLS failure) but strip paths, queries and secrets. */
export function sanitizeErrorMessage(message: unknown) {
  if (typeof message !== 'string' || !message) return undefined;
  return message
    .replace(/\b(?:https?|wss?):\/\/[^\s'"]+/gi, url => {
      try { return new URL(url).origin; }
      catch { return '[redacted URL]'; }
    })
    .replace(/\b(sk|pk|rk|xai|gsk|key)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .slice(0, 400);
}

// Time since the last successful model request in this process. A failure after a long
// idle period that dies in tens of ms points at a stale keep-alive socket being reused.
let lastSuccessAt: number | undefined;

function inspectConnection(error: unknown) {
  let e: any = error;
  let connection = false;
  let blocker: string | undefined;
  const chain = [];
  let code: string | undefined;
  for (let depth = 0; e && depth < 6; depth++, e = e.cause) {
    const current = typeof e.code === 'string' ? e.code : '';
    const safeCode = /^(?:E|UND_ERR_|DEPTH_|UNABLE_|CERT_|SELF_SIGNED_)[A-Z0-9_/]{2,80}$/.test(current) ? current : undefined;
    if (safeCode) code = safeCode;
    // A dropped or corrupted TLS transport is different from a certificate failure.
    // BAD_RECORD_MAC / DECRYPTION_FAILED mean a record was damaged in transit on that
    // socket; the socket is destroyed and a fresh connection normally succeeds.
    const dropped = /^(ERR_SSL_UNEXPECTED_EOF_WHILE_READING|ERR_TLS_HANDSHAKE_TIMEOUT)$/.test(current) ||
      /^ERR_SSL_.*(BAD_RECORD_MAC|DECRYPTION_FAILED|RECORD_LAYER_FAILURE)$/.test(current);
    const status = e.status || e.statusCode || e.response?.status;
    const http = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
    const blockedBy = status ? (http ? `HTTP ${http}` : 'status present') :
      e.name === 'AbortError' ? 'AbortError' :
      !dropped && /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(current) ? 'TLS/certificate' : undefined;
    blocker ??= blockedBy;
    chain.push({ name: errorKind(e.name), type: errorKind(e.constructor?.name),
      code: safeCode ?? (current ? 'other' : undefined), status: http, blockedBy,
      // Full detail for diagnosing TLS failures (only written to the local opt-in trace).
      rawCode: ident(current), errno: ident(e.errno), syscall: ident(e.syscall),
      fetchType: ident(e.type), library: ident(e.library), function: ident(e.function),
      opensslReason: ident(e.reason), opensslStack: Array.isArray(e.opensslErrorStack)
        ? e.opensslErrorStack.slice(0, 5).map(sanitizeErrorMessage) : undefined,
      message: sanitizeErrorMessage(e.message) });
    // OpenAI v4 uses name='Error' even on APIConnectionTimeoutError.
    if (dropped || /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENETDOWN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(current) ||
        /^APIConnection(Timeout)?Error$/.test(e.constructor?.name) || e.name === 'APIConnectionError' ||
        /^(connection error|fetch failed|socket hang up|network error)\.?$/i.test(e.message ?? e)) connection = true;
  }
  return { connection, code, chain, blocker, retryable: connection && !blocker };
}

export function isConnectionFailure(error: unknown): boolean {
  return inspectConnection(error).retryable;
}

export function connectionDiagnostics(error: unknown) {
  const failure = error instanceof Object ? failures.get(error) : undefined;
  if (failure) return failure;
  const { connection, code } = inspectConnection(error);
  return connection ? { code, reason: 'outside retry loop' as const } : undefined;
}

export function connectionFailureNotice(error: unknown): string {
  const failure = connectionDiagnostics(error);
  if (!failure) return '';
  const label = failure.code ? ` (${failure.code})` : '';
  if (failure.reason === 'outside retry loop') return `Connection error${label}. No retry count available.`;
  const count = failure.retries;
  const detail = failure.blocker ? ` (${failure.blocker})` : '';
  if (failure.reason !== 'exhausted') return `Connection error${label}. ${count} retries; ${failure.reason}${detail}.`;
  if (count === 1) return `Connection lost${label}. The single retry failed.`;
  if (count) return `Connection lost${label}. All ${count} retries failed.`;
  return `Connection lost${label}. Automatic retries are disabled.`;
}

/** Retry only a pending model request, never the surrounding tool loop. */
export async function retryConnection<T>(request: () => Promise<T>, options: RetryOptions,
  notify: (message: string) => void): Promise<T> {
  const limit = options.maxRetries ?? 8;
  let id: string | undefined;
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    const started = Date.now();
    try {
      const result = await request();
      lastSuccessAt = Date.now();
      if (id) trace(id, attempt, 'recovered', { ms: Date.now() - started });
      if (attempt) notify('Model request succeeded after reconnecting.');
      return result;
    } catch (error) {
      const { connection, code, retryable, blocker, chain } = inspectConnection(error);
      if (!connection) throw error;
      id ??= randomUUID();
      const details = { code, blocker, chain, ms: Date.now() - started, limit,
        signalAborted: !!options.signal?.aborted, timeoutMs: options.timeout,
        sinceLastSuccessMs: lastSuccessAt ? started - lastSuccessAt : undefined,
        node: process.version, openssl: process.versions.openssl };
      if (options.signal?.aborted || !retryable || attempt >= limit) {
        const reason = options.signal?.aborted ? 'aborted' : !retryable ? 'not retryable' : 'exhausted';
        trace(id, attempt, reason, details);
        if (error instanceof Object) failures.set(error, { code, retries: attempt, reason, blocker, traceId: id });
        if (reason !== 'aborted') notify(connectionFailureNotice(error));
        throw error;
      }
      const delay = Math.min(10000, (options.backoffMs ?? 1000) * 2 ** attempt);
      trace(id, attempt, 'retry', { ...details, delay });
      const label = code ? ` (${code})` : '';
      notify(`Connection lost${label}. Retrying model request in ${delay / 1000}s (${attempt + 1}/${limit}).`);
      await sleep(delay, undefined, { signal: options.signal });
    }
  }
}
