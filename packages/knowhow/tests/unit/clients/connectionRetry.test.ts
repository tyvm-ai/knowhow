import { retryConnection } from '../../../src/clients/connectionRetry';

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
  await expect(retryConnection(call, { backoffMs: 1, maxRetries: 2 }, jest.fn())).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(3);
});

it('interrupts pending backoff', async () => {
  const controller = new AbortController();
  const call = jest.fn().mockRejectedValue(new Error('Connection error.'));
  const result = retryConnection(call, { signal: controller.signal }, () => setImmediate(() => controller.abort()));
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(call).toHaveBeenCalledTimes(1);
});
