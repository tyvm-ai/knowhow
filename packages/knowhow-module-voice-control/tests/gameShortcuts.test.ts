import { focus2048, open2048, startNew2048 } from '../src/gameShortcuts';
import type { ComputerUseAdapter } from '../src/computerService';

test('recognizes polite and split-number requests without guessing missing digits', () => {
  for (const phrase of ['can you open 2048', 'open 20 48', 'could you please open twenty forty eight']) {
    expect(open2048.test(phrase)).toBe(true);
  }
  for (const phrase of ['can you open', 'can you open 24 7', 'open 2040']) {
    expect(open2048.test(phrase)).toBe(false);
  }
});

const windowInfo = { id: 116, title: '2048 • Play the Free Online Game', app: 'Google Chrome' };
const tab = { windowId: 116, url: 'https://play2048.co/', title: windowInfo.title };
function fixture() {
  const button = (title: string) => [{ title, role: 'AXButton', enabled: true, id: title, actions: ['AXPress'] }];
  const computer = {
    listWindows: jest.fn(async () => [windowInfo]),
    focusWindowById: jest.fn(async () => true),
    getActiveBrowserTab: jest.fn(async () => tab),
    accessibilityElements: jest.fn().mockResolvedValueOnce(button('N or R New Game')).mockResolvedValueOnce(button('Start New Game')),
    performAccessibilityAction: jest.fn(),
  };
  return Object.assign(computer as unknown as ComputerUseAdapter, computer);
}

test('focus alone does not reset and ambiguous windows are left to the operator', async () => {
  const c = fixture();
  expect(await focus2048(c, () => false)).toBe(116);
  c.listWindows.mockResolvedValueOnce([windowInfo, windowInfo]);
  expect(await focus2048(c, () => false)).toBeUndefined();
  expect(c.focusWindowById).toHaveBeenCalledTimes(1);
  expect(c.performAccessibilityAction).not.toHaveBeenCalled();
});

test('explicit reset uses separate fresh button identities and reports both attempts', async () => {
  const c = fixture();
  expect(await startNew2048(c, 116, () => false)).toContain('confirmation');
  expect(c.performAccessibilityAction.mock.calls).toEqual([['N or R New Game', 'AXPress'], ['Start New Game', 'AXPress']]);
});

test('target switch before confirmation stops after the first press', async () => {
  const c = fixture();
  c.getActiveBrowserTab.mockResolvedValueOnce(tab).mockResolvedValueOnce(tab).mockResolvedValueOnce({ ...tab, windowId: 123 });
  expect(await startNew2048(c, 116, () => false)).toContain('Do not repeat');
  expect(c.performAccessibilityAction).toHaveBeenCalledTimes(1);
});

test('wrong URL or cancelled command never presses buttons', async () => {
  const c = fixture();
  c.getActiveBrowserTab.mockResolvedValueOnce({ ...tab, url: 'https://example.com/' });
  await startNew2048(c, 116, () => false);
  await startNew2048(c, 116, () => true);
  expect(c.performAccessibilityAction).not.toHaveBeenCalled();
});



test.each(['stable', 'cursor', 'identity', 'window'])('Chrome without AXPress: %s', async mode => {
  const c = fixture();
  const bounds = { x: 10, y: 20, width: 80, height: 40 };
  const button = { title: 'New Game', role: 'AXButton', enabled: true, actions: ['AXShowMenu'], bounds, id: 'new' };
  const confirm = { ...button, id: 'confirm', title: 'Start New Game' };
  c.accessibilityElements.mockReset().mockResolvedValueOnce([button])
    .mockResolvedValueOnce([{ ...button, id: mode === 'identity' ? 'other' : 'new' }]).mockResolvedValue([confirm]);
  if (mode === 'window') c.getActiveBrowserTab.mockResolvedValueOnce(tab).mockResolvedValueOnce(tab)
    .mockResolvedValueOnce({ ...tab, windowId: 117 });
  c.getActiveWindow = async () => ({ bounds });
  c.moveMouse = jest.fn();
  c.mousePosition = async () => ({ x: mode === 'cursor' ? 52 : 50, y: 40 });
  c.click = jest.fn();
  await startNew2048(c, 116, () => false);
  expect(c.click).toHaveBeenCalledTimes(mode === 'stable' ? 2 : 0);
  expect(c.performAccessibilityAction).not.toHaveBeenCalled();
});

function chromeFixture(dx = 0) {
  const c = fixture();
  const bounds = { x: 10, y: 20, width: 80, height: 40 };
  const button = { title: 'New Game', role: 'AXButton', enabled: true, actions: ['AXShowMenu'], bounds, id: 'new' };
  const confirm = { ...button, id: 'confirm', title: 'Start New Game', bounds: { ...bounds, y: 60 } };
  let at = { x: 0, y: 0 };
  c.getActiveWindow = async () => ({ bounds: { x: 0, y: 0, width: 500, height: 500 } });
  c.moveMouse = jest.fn(async (p: { x: number; y: number }) => { at = p; });
  c.mousePosition = async () => ({ x: at.x + dx, y: at.y });
  c.click = jest.fn();
  return { c, button, confirm };
}

test('confirmation dialog that appears late is found by retrying the read-only inspection, no press repeats', async () => {
  const { c, button, confirm } = chromeFixture();
  c.accessibilityElements.mockReset()
    .mockResolvedValueOnce([button]).mockResolvedValueOnce([button]) // locate + hover recheck
    .mockResolvedValueOnce([]).mockResolvedValueOnce([]) // dialog not yet rendered
    .mockResolvedValue([confirm]);
  expect(await startNew2048(c, 116, () => false, 0)).toContain('confirmation');
  expect(c.click).toHaveBeenCalledTimes(2);
  expect(c.performAccessibilityAction).not.toHaveBeenCalled();
});

test.each([[1, 2], [2, 0]])('cursor offset %i px gives %i clicks', async (dx, clicks) => {
  const { c, button, confirm } = chromeFixture(dx);
  c.accessibilityElements.mockReset().mockResolvedValueOnce([button]).mockResolvedValueOnce([button]).mockResolvedValue([confirm]);
  await startNew2048(c, 116, () => false, 0);
  expect(c.click).toHaveBeenCalledTimes(clicks);
});

test('missing confirmation presses New Game once and gives up after bounded retries', async () => {
  const { c, button } = chromeFixture();
  c.accessibilityElements.mockReset().mockResolvedValueOnce([button]).mockResolvedValueOnce([button]).mockResolvedValue([]);
  expect(await startNew2048(c, 116, () => false, 0)).toContain('Do not repeat');
  expect(c.click).toHaveBeenCalledTimes(1);
  expect(c.accessibilityElements.mock.calls.length).toBeLessThan(12);
});
