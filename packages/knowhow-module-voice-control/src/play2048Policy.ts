/**
 * Adapter-specific policy for the play2048 automations. This is the only place with
 * 2048 knowledge; generic voice runtime code reaches it through automationPolicy.
 * Importing this module registers the policy (idempotent).
 */
import { AutomationPolicy, ProgressTracker, registerAutomationPolicy } from './automationPolicy';

export const gameUrl = 'https://play2048.co/';
// Exact adapter identities only. Neither registration nor telemetry grants READY.
export const is2048Adapter = (name: unknown) => name === 'play2048' || name === 'play2048Stream';

export function validBoard(board: any): boolean {
  return !!board && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(board[k])) && board.width > 0 && board.height > 0;
}

export type BoardProgress = ProgressTracker & {
  readonly value: { peak: number; moves: number; milestones: { tile: number; moves: number; elapsedMs: number; deltaMs: number }[];
    meanVisualMs?: number; meanPlanMs?: number } | undefined;
};

/** Script observations, not proof of a win. Keep only numeric aggregates. */
export function boardProgress(): BoardProgress {
  const milestones: { tile: number; moves: number; elapsedMs: number; deltaMs: number }[] = [];
  let lastTime = 0;
  let peak = 0, last = -1, visual = 0, plan = 0, count = 0;
  return {
    observe({ t, data }: any) {
      if (!Number.isFinite(t) || t < lastTime || !data) return;
      const terminal = ['won', 'game-over-no-legal-move', 'maxMoves', 'no-move'].includes(data.stop);
      const board = terminal ? data.cur : data.board;
      const n = terminal ? data.moves : data.n;
      if (!Number.isSafeInteger(n) || n <= last || !Array.isArray(board) || board.length !== 16 ||
          !Array.from(board).every((v: any) => v === 0 || (Number.isInteger(v) && v >= 2 && v <= 2048 && Number.isInteger(Math.log2(v))))) return;
      if (board.filter(Boolean).length < 2) return;
      lastTime = t;
      last = n;
      const tile = Math.max(...board);
      if (tile > peak) milestones.push({ tile, moves: n, elapsedMs: t, deltaMs: t - (milestones.at(-1)?.elapsedMs ?? 0) });
      peak = Math.max(tile, peak);
      if ([data.visualMs, data.planMs].every(v => Number.isFinite(v) && v >= 0 && v <= 300000)) {
        count++; visual += data.visualMs; plan += data.planMs;
      }
    },
    get value() {
      return last < 0 ? undefined : { peak, moves: last, milestones: [...milestones],
        ...(count ? { meanVisualMs: Math.round(visual / count), meanPlanMs: Math.round(plan / count) } : {}) };
    },
  };
}

export const play2048Policy: AutomationPolicy = {
  id: 'play2048',
  names: ['play2048', 'play2048Stream'],
  validateLaunch: ({ params }, targetUrl) =>
    targetUrl !== gameUrl || !validBoard(params.board) || params.play !== true
      ? 'incompatible play2048 targetUrl, board or play flag' : undefined,
  // Move budget is user-directed, not a calibration parameter.
  ignoredParams: ['maxMoves'],
  createProgress: boardProgress,
  classifyOutcome(finalData, progress) {
    const stop = finalData?.stop;
    if ((progress?.value as any)?.peak === 2048 && stop === 'won') return 'won';
    if (progress && stop === 'game-over-no-legal-move') return 'lost';
    return undefined;
  },
  telemetryExtras(_data, end) {
    const board = end?.cur;
    const maxTile = Array.isArray(board) && board.length === 16 && board.every(Number.isFinite) ? Math.max(...board) : undefined;
    const moves = Number.isFinite(end?.moves) && end.moves >= 0 ? end.moves : undefined;
    return { maxTile, moves };
  },
};

registerAutomationPolicy(play2048Policy);
