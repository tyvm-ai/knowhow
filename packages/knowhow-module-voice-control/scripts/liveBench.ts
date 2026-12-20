/**
 * Opt-in live benchmark driver for `knowhow voice-agent --copilot --text --vad-debug`.
 * Spawns the CLI, waits for the text prompt, types one prompt, timestamps stages,
 * and always cleans up (bounded timeout, /stop, SIGTERM, SIGKILL of the process group).
 * It never runs unless explicitly enabled: pass --live or set KNOWHOW_LIVE_BENCH=1.
 * Usage: see docs/live-bench.md.
 */
import { spawn, ChildProcess } from "child_process";
import * as readline from "readline";
import { is2048Adapter } from '../src/automationHandoff';
import type { Sample } from '../src/performanceReview';

export type Stage = "spawned" | "ready" | "promptSent" | "runtimeStart" | "firstTool" | "firstOutput" | "exited";

export interface BenchOptions {
  command: string;
  args: string[];
  prompt: string;
  /** Overall hard bound for the whole run. */
  timeoutMs: number;
  /** Max wait for the ready marker before the prompt is sent. */
  readyTimeoutMs?: number;
  /** Grace between /stop, SIGTERM and SIGKILL. */
  graceMs?: number;
  /** Optional substring (case-insensitive) the first assistant reply must contain. */
  expect?: string;
  win2048?: boolean;
  /** Stepped takeover SLA; two checks per deadline. */
  takeoverMs?: number;
  followUps?: string[];
  /** Human-gated stepped mode (requires win2048). The last step is the autonomous win turn. */
  steps?: StepSpec[];
  /** Operator gate called after each non-final step's reply; must resolve true to continue. Never auto-confirmed. */
  confirm?: (info: ConfirmInfo) => Promise<boolean>;
  /** Per-turn deadline for non-final steps (default min(timeoutMs, 120000)); timeoutMs bounds the final turn. */
  stepTimeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** One operator-gated turn of stepped mode. `check` tells the human what to verify visually. */
export interface StepSpec { prompt: string; check: string }

/** What the operator sees when asked to confirm a completed setup step. */
export interface ConfirmInfo { index: number; total: number; step: StepSpec; reply?: string }

/** Per-turn timings, all ms relative to when that turn's prompt was written to the child. */
export interface TurnTiming {
  index: number;
  prompt: string;
  /** Ms since spawn when the prompt was sent. */
  sentOffsetMs: number;
  firstToolMs?: number;
  replyMs?: number;
  /** Final turn only: runner-verified win, ms since the turn prompt. */
  verifiedWinMs?: number;
  /** Operator think time after this turn's reply (excluded from automation time and timeouts). */
  confirmMs?: number;
  confirmed?: boolean;
}

export const STEPPED_ENV = { KNOWHOW_TEXT_AS_SPEECH: "1" } as const;
export const STEPPED_2048: StepSpec[] = [
  { prompt: "Open 2048.", check: "Chrome is focused and shows the 2048 game page (https://play2048.co/) loaded." },
  { prompt: "Start a new game.", check: "The board is a fresh game: score 0 and only the two starting tiles." },
  { prompt: "Now play it yourself until you beat it.", check: "Final turn: no confirmation needed; the runner result is verified automatically." },
];

export type Verdict = "pass" | "fail" | "timeout" | "not-ready" | "exited-early" | "error";

export interface BenchResult {
  verdict: Verdict;
  reason: string;
  /** Epoch ms for each stage reached. */
  stages: Partial<Record<Stage, number>>;
  /** Ms since spawn for each stage reached. */
  offsetsMs: Partial<Record<Stage, number>>;
  /** Ms between consecutive reached stages, keyed by the later stage. */
  deltasMs: Partial<Record<Stage, number>>;
  reply?: string;
  play?: { manualKeyCalls: number; attempts: Array<{ launchMs: number; sample?: Sample; outcome?: string; captureReasons?: string[]; movesPerSecond?: number }> };
  timeline?: { ms: number; event: string; turn?: number }[];
  replies?: string[];
  taskCostUsd?: number;
  turns?: TurnTiming[];
  /** Overlap-safe timing attribution for the (final) turn; present in win2048 mode once a tool event was seen. */
  timing?: TimingAttribution;
  game?: { elapsedMs: number; actionCount: number; moves: number; stop: string; maxTile?: number };
  exitCode: number | null;
  signal: string | null;
  killed: boolean;
  totalMs: number;
}

/** One `[voice] latency <source> <id>: tool.started|completed <tool>` event; `ms` is relative to the turn prompt. */
export interface ToolEvent { ms: number; source: string; phase: "started" | "completed"; tool: string }

/**
 * Where the time of one turn went. All values are ms relative to the turn prompt.
 * Tool time is the UNION of tool intervals, so parallel/nested tools (task + engineer) never double count.
 */
export interface TimingAttribution {
  /** Turn length used as the denominator: prompt to the end of the turn (win/listening/last event). */
  totalMs: number;
  /** Prompt to first tool.started (model/runtime think + routing before any tool). */
  leadMs?: number;
  /** Wall time covered by at least one tool (union of intervals). */
  toolMs: number;
  /** Sum of every interval's own duration minus toolMs: time that ran concurrently with another tool. */
  overlapMs: number;
  /** Idle time between tool intervals (first start .. last end, no tool running). */
  gapMs: number;
  /** Last tool.completed to end of turn (reporting / return to listening). */
  tailMs?: number;
  /** First `task` tool.started to first `engineer` event: delegation handoff latency. */
  handoffMs?: number;
  /** Union wall time per tool name. */
  perToolMs: Record<string, number>;
  /** Tools that started and never completed; they are closed at the turn end. */
  unclosed: number;
  /** completed events with no matching started (ignored). */
  orphanCompleted: number;
}

type Interval = [number, number];
const union = (iv: Interval[]): { total: number; merged: Interval[] } => {
  const merged: Interval[] = [];
  for (const [a, b] of [...iv].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]);
  }
  return { total: merged.reduce((n, [a, b]) => n + (b - a), 0), merged };
};

/** Pure: pair started/completed per (source, tool) FIFO, then attribute time without double counting overlap. */
export function attributeTiming(events: ToolEvent[], endMs: number): TimingAttribution | undefined {
  const ordered = [...events].sort((a, b) => a.ms - b.ms);
  if (!ordered.some(e => e.phase === "started")) return undefined;
  const open = new Map<string, number[]>();
  const spans: { tool: string; iv: Interval }[] = [];
  let orphanCompleted = 0;
  for (const e of ordered) {
    const key = `${e.source}\u0000${e.tool}`;
    if (e.phase === "started") { open.set(key, [...(open.get(key) ?? []), e.ms]); continue; }
    const q = open.get(key);
    const at = q?.shift();
    if (at === undefined) { orphanCompleted++; continue; }
    spans.push({ tool: e.tool, iv: [at, Math.max(at, e.ms)] });
  }
  let unclosed = 0;
  for (const [key, q] of open) for (const at of q) {
    unclosed++;
    spans.push({ tool: key.split("\u0000")[1], iv: [at, Math.max(at, endMs)] });
  }
  const all = union(spans.map(s => s.iv));
  const sum = spans.reduce((n, s) => n + (s.iv[1] - s.iv[0]), 0);
  const first = all.merged[0][0];
  const last = all.merged[all.merged.length - 1][1];
  const perTool: Record<string, Interval[]> = {};
  for (const s of spans) (perTool[s.tool] ??= []).push(s.iv);
  const perToolMs: Record<string, number> = {};
  for (const t of Object.keys(perTool)) perToolMs[t] = union(perTool[t]).total;
  const firstTask = ordered.find(e => e.phase === "started" && e.source === "task");
  const firstEngineer = ordered.find(e => e.source === "engineer" && (!firstTask || e.ms >= firstTask.ms));
  const totalMs = Math.max(endMs, last);
  return {
    totalMs, leadMs: first, toolMs: all.total, overlapMs: sum - all.total,
    gapMs: (last - first) - all.total, tailMs: totalMs - last,
    ...(firstTask && firstEngineer ? { handoffMs: firstEngineer.ms - firstTask.ms } : {}),
    perToolMs, unclosed, orphanCompleted,
  };
}

export const DEFAULT_ARGS = ["voice-agent", "--copilot", "--text", "--vad-debug"];
const ORDER: Stage[] = ["spawned", "ready", "promptSent", "runtimeStart", "firstTool", "firstOutput", "exited"];

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
export const stripAnsi = (s: string) => s.replace(ANSI, "");

/** The text harness is ready once it announces itself or shows its `you> ` prompt. */
export function isReadyLine(line: string): boolean {
  const l = stripAnsi(line);
  return /Voice-agent text harness/i.test(l) || /(^|\s)you>\s*$/.test(l);
}

/** Pure classifier for a (complete) output line observed AFTER the prompt was sent. */
export function classifyLine(line: string, prompt: string): "runtimeStart" | "firstTool" | "reply" | "error" | undefined {
  // The readline prompt `you> ` has no newline, so it prefixes the next output line.
  const l = stripAnsi(line).replace(/^(\s*you>\s*)+/i, "").trim();
  if (!l) return undefined;
  // Echo of our own prompt (readline echo, `you: <text>`) must never count as progress.
  if (/^you:\s*/i.test(l)) return undefined;
  const p = prompt.trim();
  if (l === p || l.replace(/^assistant:\s*/, "") === p) return undefined;
  if (/latency task \S+: runtime start/.test(l)) return "runtimeStart";
  if (/latency task \S+: tool\.started/.test(l) || /^\W*tool\b.*:/i.test(l)) return "firstTool";
  if (/^(\[[^\]]*\]\s*)?(error|session error)\b[: ]/i.test(l) || /^error:/i.test(l)) return "error";
  if (/^assistant:\s*\S/.test(l)) return "reply";
  return undefined;
}

export function liveEnabled(argv: string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes("--live") || env.KNOWHOW_LIVE_BENCH === "1";
}

function killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, sig); return; } catch { /* not a group leader */ }
  try { child.kill(sig); } catch { /* already gone */ }
}

export async function runBench(opts: BenchOptions): Promise<BenchResult> {
  const now = opts.now ?? Date.now;
  const steps = opts.steps ?? [];
  const stepped = steps.length > 0;
  if (stepped && (!opts.win2048 || !opts.confirm || steps.length < 2)) {
    // Stepped mode is human-gated by construction: never run without win checks or an operator gate.
    return { verdict: "error", reason: "stepped mode requires win2048, a confirm gate and at least two steps", stages: {}, offsetsMs: {}, deltasMs: {}, exitCode: null, signal: null, killed: false, totalMs: 0 };
  }
  const graceMs = opts.graceMs ?? 3000;
  const readyTimeoutMs = Math.min(opts.readyTimeoutMs ?? 60000, opts.timeoutMs);
  const stages: Partial<Record<Stage, number>> = {};
  const mark = (s: Stage) => { if (stages[s] === undefined) stages[s] = now(); };
  const startedAt = now();
  let verdict: Verdict | undefined;
  let reason = "";
  let reply: string | undefined;
  let killed = false;
  let game: BenchResult['game'];
  let taskCostUsd: number | undefined;
  const replies: string[] = [];
  const pending = [...(opts.followUps ?? [])];
  const timeline: NonNullable<BenchResult['timeline']> = [];
  const turns: TurnTiming[] = [];
  const toolEvents: (ToolEvent & { turn: number })[] = [];
  let turnIdx = 0;
  let turnStart = 0;
  let curPrompt = stepped ? steps[0].prompt : opts.prompt;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let sawReply = false;
  let sawListening = false;
  /** True while the operator is confirming a step; child output is ignored meanwhile. */
  let gate = false;
  const isFinalTurn = () => !stepped || turnIdx === steps.length - 1;
  const stepTimeoutMs = opts.stepTimeoutMs ?? Math.min(opts.timeoutMs, 120000);
  let exitCode: number | null = null;
  let exitSignal: string | null = null;

  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd, env: stepped ? { ...(opts.env ?? process.env), ...STEPPED_ENV } : (opts.env ?? process.env), stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  mark("spawned");

  let finish!: () => void;
  const done = new Promise<void>((r) => { finish = r; });
  const decide = (v: Verdict, why: string) => { if (!verdict) { verdict = v; reason = why; } finish(); };
  const exited = new Promise<void>((r) => child.once("close", (code, sig) => { exitCode = code; exitSignal = sig; mark("exited"); r(); }));
  child.once("error", (e) => decide("error", `spawn failed: ${e.message}`));
  child.once("close", (code, sig) => decide(stages.promptSent === undefined ? (stages.ready ? "exited-early" : "not-ready") : "exited-early",
    `process exited (code ${code}, signal ${sig}) before a valid reply`));
  child.stdin?.on("error", () => { /* EPIPE after exit is handled by close */ });

  /** Write the prompt for turn `i`; each stepped turn gets its own clock and deadline. */
  const startTurn = (i: number) => {
    turnIdx = i;
    curPrompt = stepped ? steps[i].prompt : opts.prompt;
    turnStart = now();
    sawReply = false;
    sawListening = false;
    if (stepped) {
      turns.push({ index: i + 1, prompt: curPrompt, sentOffsetMs: turnStart - (stages.spawned ?? startedAt) });
      const limit = isFinalTurn() ? opts.timeoutMs : stepTimeoutMs;
      clearTimeout(turnTimer);
      turnTimer = setTimeout(() => decide("timeout", `no completed turn ${i + 1} within ${limit}ms`), limit);
      if (isFinalTurn()) {
        const takeover = opts.takeoverMs ?? 30000;
        manualKeys = 0;
        watchdog = setInterval(() => {
          if (verdict || game) return;
          const ms = now() - turnStart;
          const event = `watchdog ${launched ? 'runner' : 'awaiting takeover'} manualKeys=${manualKeys} observedMoves=${lastMoves < 0 ? 'unknown' : lastMoves}`;
          timeline.push({ ms, event, turn: i + 1 });
          if (require.main === module) process.stderr.write(`${ms}ms ${event}\n`);
          if (!launched && ms >= takeover) decide('fail', `no automation takeover within ${takeover}ms; ${manualKeys} manual key calls`);
          else if (launched && now() - lastSample >= 35000) decide('fail', 'no observed board progress for 35s');
        }, Math.min(15000, Math.ceil(takeover / 2)));
      }
    }
    child.stdin?.write(`${curPrompt}\n`);
  };
  const sendPrompt = () => {
    if (stages.promptSent !== undefined || verdict) return;
    mark("promptSent");
    startTurn(0);
  };
  /** After a setup turn's reply and return to listening, hand control to the human. */
  const maybeGate = () => {
    if (!stepped || isFinalTurn() || gate || verdict || !sawReply || !sawListening) return;
    gate = true;
    clearTimeout(turnTimer);
    const t = turns[turnIdx];
    const asked = now();
    const info: ConfirmInfo = { index: turnIdx + 1, total: steps.length, step: steps[turnIdx], reply: replies[replies.length - 1] };
    Promise.resolve().then(() => opts.confirm!(info)).then((ok) => {
      t.confirmMs = now() - asked;
      t.confirmed = ok === true;
      if (verdict) return;
      if (ok !== true) return decide("fail", `operator did not confirm step ${info.index}: ${info.step.prompt}`);
      gate = false;
      startTurn(turnIdx + 1);
    }, (e) => decide("error", `confirmation failed: ${e?.message ?? e}`));
  };

  const buffers = { out: "", err: "" };
  let launched = false;
  let manualKeys = 0;
  const attempts: NonNullable<BenchResult['play']>['attempts'] = [];
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let lastSample = 0;
  let lastMoves = -1;
  const onLine = (raw: string, key: 'out' | 'err') => {
    const line = stripAnsi(raw);
    if (stages.ready === undefined) {
      if (isReadyLine(line)) { mark("ready"); sendPrompt(); }
      return;
    }
    // Only output produced after the prompt was written can advance stages.
    if (stages.promptSent === undefined) return;
    const kind = classifyLine(line, curPrompt);
    if (opts.win2048 && !verdict) {
      if (gate) return;
      if (key === 'out' && kind === 'reply') {
        mark('firstOutput');
        replies.push(line.replace(/^(?:you>\s*)?assistant:\s*/, ''));
        if (stepped) { turns[turnIdx].replyMs ??= now() - turnStart; sawReply = true; maybeGate(); }
      }
      if (key !== 'err') return;
      const cost = line.match(/^\[cost\] task \$([\d.]+)$/);
      if (cost) taskCostUsd = Number(cost[1]);
      if (kind === 'error') return decide('error', 'session error');
      if (!line.startsWith('[voice] ')) return;
      const log = line.slice(8);
      const stage = log.match(/^latency (task|engineer) \S+: (tool\.(?:started|completed) \w+)/);
      const report = log.match(/^Engineer result: \{"state":"([A-Z_]+)"/);
      const performance = log.match(/^automation performance: (\{.*\})$/);
      if (performance && launched) {
        try {
          const review = JSON.parse(performance[1]);
          const point = review.samples.at(-1);
          if (!is2048Adapter(review.name) || !Number.isFinite(point?.elapsedMs)) return;
          const attempt = attempts.at(-1);
          if (attempt) {
            attempt.sample = point;
            attempt.outcome = review.outcome;
            attempt.captureReasons = review.captureReasons;
            if (point.elapsedMs > 0 && Number.isSafeInteger(point.progress?.moves))
              attempt.movesPerSecond = point.progress.moves * 1000 / point.elapsedMs;
          }
          if (point?.progress?.moves > lastMoves) {
            lastMoves = point.progress.moves;
            lastSample = now();
          }
          const ms = now() - turnStart;
          const event = `performance ${JSON.stringify({ outcome: review.outcome, reasons: review.captureReasons, ...point })}`;
          timeline.push(stepped ? { ms, event, turn: turnIdx + 1 } : { ms, event });
          if (require.main === module) process.stderr.write(`${ms}ms ${event}\n`);
        } catch { /* Malformed diagnostics cannot affect verdict. */ }
      }
      // Local shortcut attempts (no LLM) are logged like any other action; they require a parked/listening state.
      const shortcut = log.match(/^latency shortcut: (.+)$/);
      if (stage || report || shortcut) {
        const ms = now() - turnStart;
        const event = stage ? `${stage[1]} ${stage[2]}` : report ? `engineer ${report[1]}` : `shortcut ${shortcut![1].trim()}`;
        const tool = stage?.[2].match(/^tool\.(started|completed) (\w+)$/);
        if (stage && tool) toolEvents.push({ ms, source: stage[1], phase: tool[1] as 'started' | 'completed', tool: tool[2], turn: turnIdx });
        if (event === 'task tool.started computerUsePressKey') manualKeys++;
        if (event === 'task tool.started computerUseRunAutomation') {
          launched = true;
          attempts.push({ launchMs: ms });
          lastMoves = -1;
          lastSample = now();
        }
        if (event === 'task tool.completed computerUseRunAutomation') launched = false;
        timeline.push(stepped ? { ms, event, turn: turnIdx + 1 } : { ms, event });
        if (stepped && event.startsWith('task tool.started')) turns[turnIdx].firstToolMs ??= ms;
        if (require.main === module) process.stderr.write(`${ms}ms ${event}\n`);
      }
      // Only a listening state AFTER the reply (parked) releases the operator gate.
      if (log === 'listening' && sawReply) { sawListening = true; maybeGate(); }
      const marker = log.match(/^automation result: (\{.*\})$/);
      if (marker && launched) {
        try {
          const result = JSON.parse(marker[1]);
          if (!is2048Adapter(result.name)) return;
          if (!isFinalTurn()) return decide('fail', `play2048 ran during setup step ${turnIdx + 1}`);
          game = result;
          const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
          const won = result.stop === 'won' && result.maxTile === 2048 && result.dryRun === false &&
            !result.error && positive(result.actionCount) && positive(result.moves) &&
            result.moves <= result.actionCount && Number.isFinite(result.elapsedMs) && result.elapsedMs > 0;
          if (!won) return decide('fail', `unverified play2048 result: ${result.stop}`);
          const winMs = now() - turnStart;
          timeline.push(stepped ? { ms: winMs, event: 'verified win', turn: turnIdx + 1 } : { ms: winMs, event: 'verified win' });
          if (stepped) turns[turnIdx].verifiedWinMs = winMs;
        } catch { decide('error', 'malformed automation result'); }
        return;
      }
      if (game && !launched && log === 'listening') {
        decide('pass', 'verified play2048 win; operator returned to listening');
      }
    }
    if (kind === "runtimeStart") mark("runtimeStart");
    else if (kind === "firstTool") mark("firstTool");
    else if (kind === "error") decide("error", `error line: ${line.trim().slice(0, 200)}`);
    else if (kind === "reply") {
      mark("firstOutput");
      reply = line.replace(/^(\s*you>\s*)+/i, "").trim().replace(/^assistant:\s*/, "");
      replies.push(reply);
      if (opts.expect && !reply.toLowerCase().includes(opts.expect.toLowerCase())) {
        decide("fail", `reply did not contain expected text "${opts.expect}"`);
      } else if (pending.length && !verdict) {
        child.stdin?.write(`${pending.shift()}\n`);
      } else decide("pass", "assistant reply received after prompt");
    }
  };
  const feed = (key: "out" | "err") => (chunk: Buffer) => {
    buffers[key] += chunk.toString("utf8");
    const parts = buffers[key].split(/\r?\n/);
    buffers[key] = parts.pop() ?? "";
    for (const p of parts) onLine(p, key);
    // The `you> ` prompt has no trailing newline; check the partial tail for readiness.
    if (stages.ready === undefined && isReadyLine(buffers[key])) { buffers[key] = ""; mark("ready"); sendPrompt(); }
  };
  child.stdout?.on("data", feed("out"));
  child.stderr?.on("data", feed("err"));

  const readyTimer = setTimeout(() => { if (stages.ready === undefined) decide("not-ready", `no ready marker within ${readyTimeoutMs}ms`); }, readyTimeoutMs);
  // Stepped mode uses per-turn deadlines so operator think time never counts against the run.
  const hardTimer = stepped ? undefined : setTimeout(() => decide("timeout", `no reply within ${opts.timeoutMs}ms`), opts.timeoutMs);

  await done;
  const endedAt = now();
  clearInterval(watchdog);
  clearTimeout(readyTimer);
  clearTimeout(hardTimer);
  clearTimeout(turnTimer);

  // Cleanup: polite /stop, then SIGTERM, then SIGKILL; always bounded.
  if (exitCode === null && exitSignal === null && child.exitCode === null) {
    const waitExit = (ms: number) => Promise.race([exited, new Promise<void>((r) => setTimeout(r, ms))]);
    try { child.stdin?.write("/stop\n"); child.stdin?.end(); } catch { /* ignore */ }
    await waitExit(graceMs);
    if (child.exitCode === null && child.signalCode === null) { killed = true; killGroup(child, "SIGTERM"); await waitExit(graceMs); }
    if (child.exitCode === null && child.signalCode === null) { killGroup(child, "SIGKILL"); await waitExit(graceMs); }
  }
  // Reap group stragglers even when the leader exited.
  if (child.pid !== undefined && process.platform !== "win32") { try { process.kill(-child.pid, "SIGKILL"); } catch { /* none left */ } }

  const t0 = stages.spawned ?? startedAt;
  const offsetsMs: BenchResult["offsetsMs"] = {};
  const deltasMs: BenchResult["deltasMs"] = {};
  let prev = t0;
  // A direct answer can precede the first tool (waitForInput).
  for (const s of ORDER.filter(s => stages[s] !== undefined).sort((a, b) => stages[a]! - stages[b]!)) {
    const at = stages[s];
    if (at === undefined) continue;
    offsetsMs[s] = at - t0;
    deltasMs[s] = at - prev;
    prev = at;
  }
  if (opts.win2048 && verdict === 'pass' && (exitCode !== 0 || killed || exitSignal)) {
    verdict = 'error'; reason = 'unclean session exit';
  }
  const timing = attributeTiming(toolEvents.filter(e => e.turn === turnIdx), endedAt - turnStart);
  return { verdict: verdict ?? "error", reason, stages, offsetsMs, deltasMs, reply, replies, taskCostUsd, ...(timing ? { timing } : {}), game, timeline,
    ...(stepped ? { turns, play: { manualKeyCalls: manualKeys, attempts } } : {}), exitCode, signal: exitSignal, killed, totalMs: now() - startedAt };
}

/**
 * Operator gate reading real stdin. Only an explicit "y"/"yes" continues; anything else (including EOF)
 * is a refusal. Questions go to `output` (stderr in the CLI) so stdout stays pure JSON.
 */
export function createStdinConfirm(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): { confirm: (i: ConfirmInfo) => Promise<boolean>; close: () => void } {
  const rl = readline.createInterface({ input, terminal: false });
  const queue: string[] = [];
  let waiter: ((l: string | null) => void) | undefined;
  let ended = false;
  rl.on("line", (l) => { if (waiter) { const w = waiter; waiter = undefined; w(l); } else queue.push(l); });
  rl.on("close", () => { ended = true; if (waiter) { const w = waiter; waiter = undefined; w(null); } });
  const next = () => new Promise<string | null>((r) => {
    if (queue.length) return r(queue.shift()!);
    if (ended) return r(null);
    waiter = r;
  });
  return {
    close: () => rl.close(),
    confirm: async (i) => {
      output.write(`\n[step ${i.index}/${i.total}] sent: ${i.step.prompt}\n`);
      if (i.reply) output.write(`  assistant: ${i.reply}\n`);
      output.write(`  VERIFY VISUALLY: ${i.step.check}\n  Type "yes" to continue to the next step, anything else aborts: `);
      const a = await next();
      return a !== null && /^\s*y(es)?\s*$/i.test(a);
    },
  };
}

export function parseArgs(argv: string[]): { opts?: Omit<BenchOptions, "command" | "args"> & { command?: string; stepped?: boolean }; help: boolean; live: boolean } {
  const get = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const help = argv.includes("--help") || argv.includes("-h");
  const live = argv.includes("--live");
  const stepped = argv.includes("--stepped");
  const prompt = get("--prompt") ?? (stepped ? STEPPED_2048[STEPPED_2048.length - 1].prompt : undefined);
  if (!prompt) return { help, live };
  const bin = get("--bin");
  return {
    help, live,
    opts: {
      prompt,
      win2048: argv.includes('--win2048') || stepped,
      stepped,
      followUps: argv.flatMap((a, i) => a === '--follow-up' && argv[i+1] ? [argv[i+1]] : []),
      timeoutMs: Number(get("--timeout-ms") ?? (argv.includes('--win2048') || stepped ? 420000 : 120000)),
      readyTimeoutMs: Number(get("--ready-timeout-ms") ?? 60000),
      stepTimeoutMs: get("--step-timeout-ms") ? Number(get("--step-timeout-ms")) : undefined,
      graceMs: Number(get("--grace-ms") ?? 3000),
      expect: get("--expect"),
      command: bin,
    },
  };
}

const USAGE = `Usage: npx ts-node scripts/liveBench.ts --live --prompt "<text>" [--expect <substr> | --win2048 | --stepped]
  [--timeout-ms 120000] [--step-timeout-ms 120000] [--ready-timeout-ms 60000] [--grace-ms 3000] [--bin <knowhow>] [--json]
--stepped: human-gated win2048 (Open 2048. / Start a new game. / Now play it yourself until you beat it.);
  after each setup step verify the screen, then type "yes" on this terminal's stdin to continue.
Opt-in only: requires --live or KNOWHOW_LIVE_BENCH=1. Runs: knowhow voice-agent --copilot --text --vad-debug`;

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.help || !parsed.opts) { process.stderr.write(`${USAGE}\n`); return parsed.help ? 0 : 2; }
  if (!liveEnabled(argv, env)) { process.stderr.write(`live benchmark is opt-in; pass --live or set KNOWHOW_LIVE_BENCH=1\n`); return 2; }
  const { opts } = parsed;
  const gate = opts.stepped ? createStdinConfirm(process.stdin, process.stderr) : undefined;
  let result: BenchResult;
  try {
    result = await runBench({ ...opts, command: opts.command ?? "knowhow", args: DEFAULT_ARGS,
      ...(gate ? { steps: STEPPED_2048, confirm: gate.confirm } : {}) });
  } finally { gate?.close(); }
  process.stdout.write(argv.includes("--json") ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`);
  return result.verdict === "pass" ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then((c) => process.exit(c), (e) => { process.stderr.write(`${e?.stack ?? e}\n`); process.exit(1); });
}
