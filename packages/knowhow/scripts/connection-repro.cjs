// From the repo root after compiling: node packages/knowhow/scripts/connection-repro.cjs [--once]
// Keep probe decisions out of the live agent trace. No credentials or model calls.
const fs = require('node:fs');
const path = require('node:path');
const OpenAI = require('openai');
const { retryConnection, connectionDiagnostics } = require('../ts_build/src/clients/connectionRetry');
const dir = path.resolve('.knowhow/network/repro');
const traceDir = path.join(dir, '.knowhow/network');
fs.mkdirSync(traceDir, { recursive: true, mode: 0o700 });
const until = Date.now() + 48 * 3600000;
fs.writeFileSync(path.join(traceDir, 'until'), String(until));
process.chdir(dir);
const config = { apiKey: 'invalid-probe', baseURL: 'https://api.openai.com/v1',
  organization: null, project: null, timeout: 10000, maxRetries: 0 };
const live = new OpenAI(config);
// Reproduce one possible nested blocker through the actual SDK wrapper, offline.
const simulated = new OpenAI({ ...config, fetch: async () => {
  const cause = Object.assign(new Error(), { name: 'AbortError' });
  throw new TypeError('fetch failed', { cause });
} });
async function probe(kind, client) {
  const start = Date.now();
  let attempts = 0;
  let status, failure;
  try {
    await retryConnection(async () => {
      attempts++;
      const result = await client.models.list().withResponse();
      status = result.response.status;
    }, { maxRetries: 1, timeout: config.timeout }, () => {});
  } catch (error) {
    status = typeof error.status === 'number' ? error.status : undefined;
    failure = connectionDiagnostics(error);
  }
  const row = { at: new Date(start), kind, attempts, ms: Date.now() - start, status, failure };
  fs.appendFileSync('samples.jsonl', JSON.stringify(row) + '\n', { mode: 0o600 });
}
async function tick(n) {
  if (Date.now() >= until) return;
  if (n % 10 === 0) await probe('simulated-nested-abort', simulated);
  await probe('sdk-models-expected-401', live);
  if (!process.argv.includes('--once')) setTimeout(() => tick(n + 1), 15000);
}
tick(0);
