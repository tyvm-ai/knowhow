import { connectionFailureNotice, retryConnection } from '../../../src/clients/connectionRetry';

it('recovers from SDK and nested DNS failures without restarting the agent', async () => {
  const call = jest.fn().mockRejectedValueOnce(new Error('Connection error.'))
    .mockRejectedValueOnce({ cause: { code: 'EAI_AGAIN' } }).mockResolvedValue('ok');
  const log = jest.fn();
  await expect(retryConnection(call, { backoffMs: 1 }, log)).resolves.toBe('ok');
  expect(call).toHaveBeenCalledTimes(3);
  expect(log).toHaveBeenCalledTimes(3);
});

it.each([{ status: 401, message: 'Connection error.' }, { message: 'fetch failed', cause: { code: 'CERT_HAS_EXPIRED' } }, new Error('Invalid request')])('does not retry permanent failures', async error => {
  const call = jest.fn().mockRejectedValue(error);
  await expect(retryConnection(call, { backoffMs: 1 }, jest.fn())).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(1);
});

it('bounds retries and preserves the final error', async () => {
  const error = new Error('Connection error.');
  const call = jest.fn().mockRejectedValue(error);
  const log = jest.fn();
  await expect(retryConnection(call, { backoffMs: 1, maxRetries: 2 }, log)).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(3);
  expect(log.mock.calls.flat()).toEqual([
    expect.stringContaining('(1/2)'), expect.stringContaining('(2/2)'),
    'Connection lost. All 2 retries failed.',
  ]);
  expect(connectionFailureNotice(error)).toBe('Connection lost. All 2 retries failed.');
  expect(connectionFailureNotice(new Error('Connection error.'))).toContain('No retry count');
  expect(connectionFailureNotice(new Error('Invalid request'))).toBe('');
});

it('interrupts pending backoff', async () => {
  const controller = new AbortController();
  const call = jest.fn().mockRejectedValue(new Error('Connection error.'));
  const result = retryConnection(call, { signal: controller.signal }, () => setImmediate(() => controller.abort()));
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(call).toHaveBeenCalledTimes(1);
});


import OpenAI from 'openai';
import { connectionDiagnostics } from '../../../src/clients/connectionRetry';

it('handles the SDK timeout and a temporary TLS disconnect before recovery', async () => {
  const call = jest.fn().mockRejectedValueOnce(new OpenAI.APIConnectionTimeoutError())
    .mockRejectedValueOnce(new OpenAI.APIConnectionError({ cause: Object.assign(new Error(), { code: 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING' }) }))
    .mockResolvedValue('ok');
  const log = jest.fn();
  await expect(retryConnection(call, { backoffMs: 0 }, log)).resolves.toBe('ok');
  expect(log).toHaveBeenCalledWith(expect.stringContaining('ERR_SSL_UNEXPECTED_EOF_WHILE_READING'));
  expect(call).toHaveBeenCalledTimes(3);
});

it('records eight retries and the transport code without copying sensitive cause text', async () => {
  const error = new OpenAI.APIConnectionError({ cause: Object.assign(new Error('private'), { code: 'ECONNRESET' }) });
  const call = jest.fn().mockRejectedValue(error);
  await expect(retryConnection(call, { backoffMs: 0 }, jest.fn())).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(9);
  expect(connectionDiagnostics(error)).toMatchObject({ code: 'ECONNRESET', retries: 8, reason: 'exhausted', traceId: expect.any(String) });
  expect(JSON.stringify(connectionDiagnostics(error))).not.toContain('private');
});

it('explains why certificate failures did not retry', async () => {
  const error = new OpenAI.APIConnectionError({ cause: Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' }) });
  const call = jest.fn().mockRejectedValue(error);
  await expect(retryConnection(call, {}, jest.fn())).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(1);
  expect(connectionDiagnostics(error)).toMatchObject({ code: 'CERT_HAS_EXPIRED', retries: 0, reason: 'not retryable', blocker: 'TLS/certificate' });
});

it.each([
  [{ response: { status: 403 } }, 'HTTP 403'],
  [{ name: 'AbortError' }, 'AbortError'],
] as const)('identifies nested blockers without exposing cause text: %p', async (cause, blocker) => {
  const error = new OpenAI.APIConnectionError({ cause: Object.assign(new Error('private'), { cause }) });
  const call = jest.fn().mockRejectedValue(error);
  await expect(retryConnection(call, {}, jest.fn())).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(1);
  expect(connectionFailureNotice(error)).toContain(`not retryable (${blocker})`);
  expect(connectionDiagnostics(error)).toMatchObject({ blocker, retries: 0, traceId: expect.any(String) });
  expect(JSON.stringify(connectionDiagnostics(error))).not.toContain('private');
});



import { sanitizeErrorMessage } from '../../../src/clients/connectionRetry';
import * as fs from 'node:fs';

it('records the full TLS failure detail in the local trace without secrets', async () => {
  const dir = '.knowhow/network';
  const tmp = fs.mkdtempSync(require('node:os').tmpdir() + '/kh-');
  const cwd = process.cwd();
  process.chdir(tmp);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/until`, String(Date.now() + 60000));
    const tls = Object.assign(new Error('write EPROTO 4C:error:0A000119:SSL routines:ssl3_get_record:decryption failed or bad record mac'),
      { code: 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC', library: 'SSL routines', reason: 'decryption failed or bad record mac', errno: -71, syscall: 'write' });
    const fetchErr = Object.assign(new Error('request to https://api.openai.com/v1/chat/completions?key=sk-abcdefghijklmnop failed'), { name: 'FetchError', type: 'system', cause: tls });
    const error = new OpenAI.APIConnectionError({ cause: fetchErr });
    await expect(retryConnection(jest.fn().mockRejectedValue(error), { maxRetries: 0 }, jest.fn())).rejects.toBe(error);
    await new Promise(r => setTimeout(r, 50));
    const row = JSON.parse(fs.readFileSync(`${dir}/requests.jsonl`, 'utf8').trim().split('\n').pop()!);
    const text = JSON.stringify(row);
    expect(text).toContain('ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC');
    expect(text).toContain('bad record mac');
    expect(text).toContain('https://api.openai.com');
    expect(text).not.toContain('sk-abcdefghijklmnop');
    expect(text).not.toContain('/v1/chat');
    expect(row).toMatchObject({ openssl: process.versions.openssl });
  } finally {
    process.chdir(cwd);
  }
});

it('sanitizes error messages', () => {
  expect(sanitizeErrorMessage('Bearer abc.def failed at https://x.com/a?b=1')).toBe('Bearer [redacted] failed at https://x.com');
  expect(sanitizeErrorMessage('https://user:secret@example.org:8443/path')).toBe('https://example.org:8443');
});

it.each(['ERR_SSL_SSL/TLS_ALERT_BAD_RECORD_MAC', 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC'])('retries corrupted TLS records (%s) on a fresh connection', async code => {
  const call = jest.fn()
    .mockRejectedValueOnce(new OpenAI.APIConnectionError({ cause: Object.assign(new Error('bad record mac'), { name: 'FetchError', code }) }))
    .mockResolvedValue('ok');
  await expect(retryConnection(call, { backoffMs: 0 }, jest.fn())).resolves.toBe('ok');
  expect(call).toHaveBeenCalledTimes(2);
});
