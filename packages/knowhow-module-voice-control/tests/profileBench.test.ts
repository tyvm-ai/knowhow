import { profileBench } from '../scripts/profileBench';

test('isolate setup and takeover, excluding parking, overlap and live gameplay', () => {
  const [open, play] = profileBench({ timeline: [
    { turn: 1, ms: 10, event: 'shortcut focused' },
    { turn: 1, ms: 20, event: 'task tool.started waitForInput' },
    { turn: 2, ms: 2, event: 'task tool.completed waitForInput' },
    { turn: 2, ms: 5, event: 'engineer tool.started computerUseTestAutomation' },
    { turn: 2, ms: 6, event: 'task tool.started computerUsePressKey' },
    { turn: 2, ms: 7, event: 'task tool.completed computerUsePressKey' },
    { turn: 2, ms: 10, event: 'engineer tool.completed computerUseTestAutomation' },
    { turn: 2, ms: 12, event: 'engineer READY' },
    { turn: 2, ms: 15, event: 'task tool.started computerUseRunAutomation' },
    { turn: 2, ms: 1000, event: 'task tool.started computerUsePressKey' },
  ] });
  expect(open).toMatchObject({ endMs: 20, calls: [], milestones: [{ ms: 10 }] });
  expect(play).toMatchObject({ firstKeyCallMs: 6, manualKeyCalls: 1, firstTestMs: 5, readyToLaunchMs: 3,
    launchMs: 15, outsideLoggedToolsMs: 10, timing: { toolMs: 5, orphanCompleted: 0 } });
});

test('report partial build without assuming a launch', () => {
  const [phase] = profileBench({ timeline: [{ ms: 45, event: 'engineer tool.started computerUseWriteAutomation' }] });
  expect(phase.firstWriteMs).toBe(45);
  expect(phase.launchMs).toBeUndefined();
});
