import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VoiceHistory } from '../src/voiceHistory';
import { VoiceSession } from '../src/VoiceSession';
import { createTestServices } from './helpers/services';

const dir = mkdtempSync(join(tmpdir(), 'voice-history-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('disk memory is optional, private, and bounded across restarts', () => {
  const file = join(dir, 'history.json');
  const history = new VoiceHistory(file);
  for (let n = 0; n < 14; n++) history.remember({ role: 'user', text: String(n) });
  expect(new VoiceHistory().entries).toEqual([]);
  expect(new VoiceHistory(file).entries).toHaveLength(12);
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0);
  for (let n = 0; n < 5; n++) history.remember({ role: 'assistant', text: 'x'.repeat(5000) });
  expect(new VoiceHistory(file).entries).toHaveLength(3);
  writeFileSync(file, 'broken');
  expect(new VoiceHistory(file).entries).toEqual([]);
});

test('both roles get prior dialogue only when they are invoked', async () => {
  const historyFile = join(dir, 'dialogue.json');
  new VoiceHistory(historyFile).remember({ role: 'assistant', text: 'We discussed zoom shortcuts.' });
  const calls: string[] = [];
  const runtime = { start: jest.fn(async ({ initialInput }) => {
    calls.push(initialInput.content);
    return { taskId: 'test', done: Promise.resolve({ answer: 'OK', costUsd: 0 }),
      send: jest.fn(), stop: jest.fn(), interrupt: jest.fn(), async *events() {} };
  }) };
  const session = new VoiceSession(runtime, { async *events() {
    expect(calls).toHaveLength(0);
    yield { type: 'transcript.final', text: 'Can you build that automation?', utteranceId: 'turn', timestamp: Date.now(), activation: 'programmatic' };
    expect(calls).toHaveLength(1);
    await runtime.start.mock.calls[0][0].controls.engineer('build zoom shortcuts automation');
  } }, undefined, { services: createTestServices(), agent: 'operator', packs: [], initialMode: 'command',
    copilot: { engineer: 'worker', runtime, historyFile } });
  await session.run(new AbortController().signal);
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call).toContain('We discussed zoom shortcuts.');
});
