import type { ComputerUseAdapter } from './computerService';
import { gameUrl } from './automationHandoff';

export const open2048 = /^(?:(?:can|could|would) you )?(?:please )?open (?:2048|20 48|twenty forty eight|two thousand (?:and )?forty eight)(?: in (?:google )?chrome)?$/;
export const resetGame = /^(?:please )?start (?:a )?new game$/;

/** Focus only. Never navigate, reset or send input on a title match. */
export async function focus2048(computer: ComputerUseAdapter | undefined, cancelled: () => boolean) {
  if (!computer?.getActiveBrowserTab || !computer.listWindows || !computer.focusWindowById) return;
  try {
    const candidates = (await computer.listWindows()).filter(w => w.app === 'Google Chrome' &&
      /^2048 • Play the Free Online Game(?: - Google Chrome)?$/.test(w.title));
    const id = candidates[0]?.id;
    if (candidates.length !== 1 || id == null || cancelled()) return;
    if (computer.getActiveWindow && (await computer.getActiveWindow())?.app === 'Google Chrome') {
      const current = await computer.getActiveBrowserTab();
      if (current.windowId === id && current.url === gameUrl && !cancelled()) return id;
    }
    if (cancelled()) return;
    if (!await computer.focusWindowById(id)) return;
    const tab = await computer.getActiveBrowserTab();
    if (tab.windowId === id && tab.url === gameUrl) return id;
  } catch { /* Operator handles missing or unverifiable targets normally. */ }
}


/** Only for a separate, explicit reset turn in the verified window. Never
 * retry a press. Let the operator inspect the result even on partial failure.
 * Only the read-only locate/stabilize phase before a press is retried: Chrome
 * exposes the web buttons without AXPress (click path) and the confirmation
 * dialog animates in, so its button is often absent or still moving at first look. */
export async function startNew2048(computer: ComputerUseAdapter, windowId: number, cancelled: () => boolean, retryMs = 150) {
  let attempted = '';
  const matches = async () => {
    const tab = await computer.getActiveBrowserTab?.();
    return tab?.windowId === windowId && tab.url === gameUrl && !cancelled();
  };
  const sleep = () => new Promise(resolve => setTimeout(resolve, retryMs));
  /** 'pressed' | 'retry' (nothing pressed, state may still settle) | 'stop' (unsafe, give up). */
  const attempt = async (confirm: boolean): Promise<'pressed' | 'retry' | 'stop'> => {
    const inspect = async () => (await computer.accessibilityElements({ maxDepth: 24, maxElements: 1000, interactiveOnly: true }))
      .filter(b => b.role === 'AXButton' && b.enabled === true &&
        (confirm ? b.title === 'Start New Game' : /^(?:N or R )?New Game$/.test(b.title)));
    const buttons = await inspect();
    if (!await matches()) return 'stop';
    if (buttons.length !== 1) return confirm && buttons.length === 0 ? 'retry' : 'stop';
    const button = buttons[0];
    const press = button.actions.includes('AXPress');
    if (!press) {
      // Chrome exposes these web buttons without AXPress. Never cache
      // coordinates; recheck focus, identity, bounds and cursor after hover.
      const b = button.bounds;
      const w = (await computer.getActiveWindow?.())?.bounds;
      if (cancelled() || !w || !b || !computer.mousePosition || !(b.width > 1 && b.height > 1 &&
        b.x >= w.x && b.y >= w.y && b.x + b.width <= w.x + w.width && b.y + b.height <= w.y + w.height)) return 'stop';
      const point = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
      await computer.moveMouse(point);
      const fresh = await inspect();
      if (!await matches()) return 'stop';
      const cursor = await computer.mousePosition();
      // Sub-pixel/retina rounding may shift the reported cursor by one pixel.
      if (!cursor || Math.abs(cursor.x - point.x) > 1 || Math.abs(cursor.y - point.y) > 1 || cancelled()) return 'stop';
      if (fresh.length !== 1 || fresh[0].id !== button.id || fresh[0].title !== button.title ||
        JSON.stringify(fresh[0].bounds) !== JSON.stringify(b)) return 'retry';
    }
    attempted = confirm ? 'New Game and Start New Game confirmation' : 'New Game';
    if (press) await computer.performAccessibilityAction(button.id, 'AXPress');
    else await computer.click('left');
    return 'pressed';
  };
  try {
    if (!await matches()) return;
    for (const confirm of [false, true]) {
      if (confirm) await sleep();
      let result = await attempt(confirm);
      // Hover/dialog animations can move a button: retry the read-only phase a few times (nothing pressed yet).
      for (let n = 0; result === 'retry' && n < 6; n++) { await sleep(); result = await attempt(confirm); }
      if (result !== 'pressed') break;
    }
  } catch { /* State may have changed even if the native action threw. */ }
  if (attempted) return `Local action attempted ${attempted} in verified 2048 window ${windowId}. Inspect the board before acting. Do not repeat a reset. If the confirmation dialog remains, complete it.`;
}
