import { attributeTiming, classifyLine, isReadyLine, liveEnabled, parseArgs, main, runBench, stripAnsi, createStdinConfirm, STEPPED_2048, STEPPED_ENV } from "../scripts/liveBench";

/** Runs a fake CLI (node -e) in place of knowhow; never touches the real agent. */
const fake = (body: string) => ({ command: process.execPath, args: ["-e", body] });
const READY = `process.stderr.write("Voice-agent text harness. Type /stop to exit.\\n"); process.stdout.write("you> ");`;
const onLine = (handler: string) =>
  `${READY} let b=""; process.stdin.on("data",d=>{b+=d; let i; while((i=b.indexOf("\\n"))>=0){const l=b.slice(0,i); b=b.slice(i+1); if(l==="/stop") process.exit(0); ${handler}}});`;

describe("liveBench pure helpers", () => {
  it("detects readiness and strips ansi", () => {
    expect(isReadyLine("\u001b[32mVoice-agent text harness. Type /stop\u001b[0m")).toBe(true);
    expect(isReadyLine("you> ")).toBe(true);
    expect(isReadyLine("loading model")).toBe(false);
    expect(stripAnsi("\u001b[1mx\u001b[0m")).toBe("x");
  });
  it("does not treat prompt echoes as progress", () => {
    expect(classifyLine("you: assistant: hi", "assistant: hi")).toBeUndefined();
    expect(classifyLine("you> hello", "hello")).toBeUndefined();
    expect(classifyLine("hello", "hello")).toBeUndefined();
    expect(classifyLine("you> assistant: fake", "assistant: fake")).toBeUndefined();
    expect(classifyLine("you> assistant: pong", "ping")).toBe("reply");
  });
  it("classifies stages and replies", () => {
    expect(classifyLine("latency task abc: runtime start +5ms (5ms total)", "p")).toBe("runtimeStart");
    expect(classifyLine("latency task abc: tool.started foo +5ms (9ms total)", "p")).toBe("firstTool");
    expect(classifyLine("assistant: done", "p")).toBe("reply");
    expect(classifyLine("assistant:", "p")).toBeUndefined();
    expect(classifyLine("error: boom", "p")).toBe("error");
  });
  it("is opt-in", async () => {
    expect(liveEnabled([], {})).toBe(false);
    expect(liveEnabled(["--live"], {})).toBe(true);
    expect(liveEnabled([], { KNOWHOW_LIVE_BENCH: "1" })).toBe(true);
    expect(parseArgs(["--prompt", "x", "--timeout-ms", "5"]).opts?.timeoutMs).toBe(5);
    const w = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    try { expect(await main(["--prompt", "x"], {})).toBe(2); } finally { w.mockRestore(); }
  });
});

describe("runBench with a fake CLI", () => {
  it("passes only after ready, prompt, and an assistant reply; records ordered stages", async () => {
    // A single pipe guarantees delivery order; stderr and stdout can race.
    const r = await runBench({ ...fake(onLine(`process.stdout.write("latency task t: runtime start +1ms (1ms total)\\nassistant: pong\\n");`)),
      prompt: "ping", timeoutMs: 8000, readyTimeoutMs: 4000, graceMs: 1000, expect: "pong" });
    expect(r.verdict).toBe("pass");
    expect(r.reply).toBe("pong");
    const s = r.stages;
    expect(s.ready!).toBeGreaterThanOrEqual(s.spawned!);
    expect(s.promptSent!).toBeGreaterThanOrEqual(s.ready!);
    expect(s.runtimeStart!).toBeGreaterThanOrEqual(s.promptSent!);
    expect(s.firstOutput!).toBeGreaterThanOrEqual(s.runtimeStart!);
    expect(r.offsetsMs.spawned).toBe(0);
    expect(r.exitCode).toBe(0);
  });

  it("does not false-win on an echoed prompt that looks like a reply", async () => {
    const r = await runBench({ ...fake(onLine(`process.stdout.write("you: "+l+"\\n");`)),
      prompt: "assistant: fake", timeoutMs: 1500, readyTimeoutMs: 1000, graceMs: 500 });
    expect(r.verdict).toBe("timeout");
    expect(r.reply).toBeUndefined();
    expect(r.stages.firstOutput).toBeUndefined();
  });

  it("does not count a pre-prompt assistant line (stale output) as a win", async () => {
    const r = await runBench({ ...fake(`process.stdout.write("assistant: stale\\n");` + onLine(``)),
      prompt: "x", timeoutMs: 1500, readyTimeoutMs: 1000, graceMs: 500 });
    expect(r.verdict).toBe("timeout");
  });

  it("fails when the reply lacks the expected text", async () => {
    const r = await runBench({ ...fake(onLine(`process.stdout.write("assistant: nope\\n");`)),
      prompt: "x", timeoutMs: 4000, readyTimeoutMs: 2000, graceMs: 500, expect: "yes" });
    expect(r.verdict).toBe("fail");
  });

  it("reports not-ready and never sends the prompt", async () => {
    const r = await runBench({ ...fake(`setInterval(()=>{},1000)`), prompt: "x", timeoutMs: 3000, readyTimeoutMs: 400, graceMs: 300 });
    expect(r.verdict).toBe("not-ready");
    expect(r.stages.promptSent).toBeUndefined();
    expect(r.stages.exited).toBeDefined();
  });

  it("reports exited-early", async () => {
    const r = await runBench({ ...fake(`${READY} process.exit(3)`), prompt: "x", timeoutMs: 3000, readyTimeoutMs: 1000, graceMs: 300 });
    expect(r.verdict).toBe("exited-early");
    expect(r.exitCode).toBe(3);
  });

  it("kills a child that ignores /stop and SIGTERM within bounds", async () => {
    const t = Date.now();
    const r = await runBench({ ...fake(`process.on("SIGTERM",()=>{}); ${READY} process.stdin.on("data",()=>{}); setInterval(()=>{},1000)`),
      prompt: "x", timeoutMs: 600, readyTimeoutMs: 400, graceMs: 300 });
    expect(r.verdict).toBe("timeout");
    expect(r.killed).toBe(true);
    expect(r.signal).toBe("SIGKILL");
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it("reports spawn errors", async () => {
    const r = await runBench({ command: "definitely-not-a-binary-xyz", args: [], prompt: "x", timeoutMs: 2000, graceMs: 200 });
    expect(r.verdict).toBe("error");
  });
});


test.each([{}, { maxTile: 1024 }, { stop: 'maxMoves' }, { dryRun: true }, { moves: 0 },
  { actionCount: '879' }, { error: 'failed' }, { elapsedMs: null }])(
  '2048 requires runner evidence, not a spoken win: %j', async (overrides) => {
    const summary = { name: 'play2048', actionCount: 879, moves: 878, elapsedMs: 182000,
      stop: 'won', maxTile: 2048, dryRun: false, ...overrides };
    const lines = ['[voice] latency task abc: tool.started computerUseRunAutomation +10ms',
      '[voice] automation result: ' + JSON.stringify(summary),
      '[voice] latency task abc: tool.completed computerUseRunAutomation +20ms', '[voice] listening'];
    const result = await runBench({ ...fake(onLine(`console.log('assistant: I won!'); console.error(${JSON.stringify(lines.join('\n'))});`)),
      timeoutMs: 2500, prompt: 'play it', win2048: true });
    expect(result.verdict).toBe(Object.keys(overrides).length ? 'fail' : 'pass');
    expect(result.game).toMatchObject(summary);
  });

test('a spoken claim without a live result never passes', async () => {
  const result = await runBench({ ...fake(onLine(`console.log('assistant: I won!'); process.exit(0);`)),
    timeoutMs: 2500, prompt: 'play it', win2048: true });
  expect(result.verdict).toBe('exited-early');
});

test('follow-ups share the child session', async () => {
  const result = await runBench({ ...fake(onLine(`console.log('assistant: received ' + l);`)),
    timeoutMs: 2500, prompt: 'first', followUps: ['second'] });
  expect(result.replies).toEqual(['received first', 'received second']);
});

describe("stepped win2048 (human-gated)", () => {
  const WIN = { name: 'play2048', actionCount: 879, moves: 878, elapsedMs: 182000, stop: 'won', maxTile: 2048, dryRun: false };
  const steps = [{ prompt: 'one', check: 'see one' }, { prompt: 'two', check: 'see two' }, { prompt: 'final', check: 'auto' }];
  /** Fake CLI: echoes env flag, replies to each prompt and parks; the final prompt runs a winning runner. */
  const cli = (win = true) => fake(onLine(
    `if(l==='final'){console.error('[voice] latency task a: tool.started computerUseRunAutomation +1ms');` +
    (win ? `console.error('[voice] automation result: ${JSON.stringify(WIN)}');` : ``) +
    `console.error('[voice] latency task a: tool.completed computerUseRunAutomation +2ms');}` +
    `console.error('[voice] latency shortcut: local-click +1ms'); console.log('assistant: ' + l + ' env=' + process.env.KNOWHOW_TEXT_AS_SPEECH); setTimeout(()=>console.error('[voice] listening'),60);`));

  it('stops a manual key loop without waiting for the game deadline', async () => {
    const f = fake(onLine(`if(l==='final') {
      setInterval(()=>console.error('[voice] latency task a: tool.started computerUsePressKey +1ms'), 10);
    } else {
      console.log('assistant: ready'); setTimeout(()=>console.error('[voice] listening'), 60);
    }`));
    const result = await runBench({ ...f, steps, win2048: true, prompt: 'final', confirm: async () => true,
      takeoverMs: 200, timeoutMs: 10000, graceMs: 500 });
    expect(result.verdict).toBe('fail');
    expect(result.reason).toMatch(/no automation takeover.*[1-9]\d* manual key calls/);
    expect(result.timeline?.some(t => t.event.startsWith('watchdog awaiting'))).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.totalMs).toBeLessThan(4000);
  });

  it("waits for operator confirmation, sets env, records per-turn timings and verifies the win", async () => {
    const asked: number[] = [];
    let sent = "";
    const r = await runBench({ ...cli(), steps, win2048: true, prompt: 'final', timeoutMs: 6000, stepTimeoutMs: 3000, readyTimeoutMs: 3000, graceMs: 500,
      confirm: async (i) => { asked.push(i.index); await new Promise(r => setTimeout(r, 150)); sent = i.reply ?? ""; return true; } });
    expect(r.verdict).toBe("pass");
    expect(asked).toEqual([1, 2]);
    expect(sent).toBe("two env=1");
    expect(r.turns).toHaveLength(3);
    expect(r.turns!.map(t => t.prompt)).toEqual(['one', 'two', 'final']);
    expect(r.turns![0].confirmed).toBe(true);
    expect(r.turns![0].confirmMs!).toBeGreaterThanOrEqual(100);
    expect(r.turns![2].verifiedWinMs).toBeGreaterThanOrEqual(0);
    expect(r.turns![0].replyMs).toBeGreaterThanOrEqual(0);
    expect(r.turns![0].firstToolMs).toBeUndefined();
    expect(r.turns![2].firstToolMs).toBeGreaterThanOrEqual(0);
    expect(r.turns![1].sentOffsetMs).toBeGreaterThan(r.turns![0].sentOffsetMs);
    expect(r.timeline!.some(e => e.event === 'shortcut local-click +1ms' && e.turn === 1)).toBe(true);
    expect(r.game).toMatchObject(WIN);
  });

  it("never advances without an explicit confirmation", async () => {
    const r = await runBench({ ...cli(), steps, win2048: true, prompt: 'final', timeoutMs: 4000, readyTimeoutMs: 3000, graceMs: 500,
      confirm: async () => false });
    expect(r.verdict).toBe("fail");
    expect(r.turns).toHaveLength(1);
    expect(r.game).toBeUndefined();
  });

  it("requires a gate and win checks", async () => {
    const r = await runBench({ ...cli(), steps, prompt: 'x', timeoutMs: 1000 });
    expect(r.verdict).toBe("error");
    expect(r.stages.spawned).toBeUndefined();
  });

  it("does not gate on a reply without a following listening state", async () => {
    const f = fake(onLine(`console.log('assistant: ok');`));
    const confirm = jest.fn(async () => true);
    const r = await runBench({ ...f, steps, win2048: true, confirm, prompt: 'final', timeoutMs: 3000, stepTimeoutMs: 700, readyTimeoutMs: 2000, graceMs: 300 });
    expect(r.verdict).toBe("timeout");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("fails if the final turn lacks runner evidence even after a spoken win", async () => {
    const r = await runBench({ ...cli(false), steps, win2048: true, confirm: async () => true, prompt: 'final', timeoutMs: 1500, stepTimeoutMs: 2000, readyTimeoutMs: 2000, graceMs: 300 });
    expect(r.verdict).toBe("timeout");
    expect(r.game).toBeUndefined();
  });

  it("fails if the runner plays during a setup step", async () => {
    const f = fake(onLine(`console.error('[voice] latency task a: tool.started computerUseRunAutomation +1ms'); console.error('[voice] automation result: ${JSON.stringify(WIN)}');`));
    const r = await runBench({ ...f, steps, win2048: true, confirm: async () => true, prompt: 'final', timeoutMs: 3000, readyTimeoutMs: 2000, graceMs: 300 });
    expect(r.verdict).toBe("fail");
    expect(r.reason).toMatch(/setup step 1/);
  });

  it("reads confirmation from a real stream; only yes continues, EOF refuses", async () => {
    const { PassThrough } = await import("stream");
    const input = new PassThrough(); const out = new PassThrough();
    const g = createStdinConfirm(input, out);
    const info = { index: 1, total: 3, step: steps[0], reply: 'hi' };
    input.write("nope\n");
    expect(await g.confirm(info)).toBe(false);
    input.write("YES\n");
    expect(await g.confirm(info)).toBe(true);
    expect(out.read().toString()).toContain("VERIFY VISUALLY: see one");
    input.end();
    expect(await g.confirm(info)).toBe(false);
    g.close();
  });

  it("parses --stepped with the default three-step prompt set and a win2048 deadline", () => {
    const p = parseArgs(["--live", "--stepped"]);
    expect(p.opts?.win2048).toBe(true);
    expect(p.opts?.stepped).toBe(true);
    expect(p.opts?.timeoutMs).toBe(420000);
    expect(STEPPED_2048.map(s => s.prompt)).toEqual(["Open 2048.", "Start a new game.", "Now play it yourself until you beat it."]);
    expect(STEPPED_ENV.KNOWHOW_TEXT_AS_SPEECH).toBe("1");
  });
});

describe("timing attribution", () => {
  const ev = (ms: number, source: string, phase: "started" | "completed", tool: string) => ({ ms, source, phase, tool });
  it("counts overlapping tools once and reports gaps, lead, tail and handoff", () => {
    const t = attributeTiming([
      ev(100, "task", "started", "computerUseRunAutomation"),
      ev(150, "engineer", "started", "computerUseRunAutomation"),
      ev(400, "engineer", "completed", "computerUseRunAutomation"),
      ev(500, "task", "completed", "computerUseRunAutomation"),
      ev(700, "task", "started", "computerUsePressKey"),
      ev(750, "task", "completed", "computerUsePressKey"),
    ], 1000)!;
    expect(t.leadMs).toBe(100);
    expect(t.toolMs).toBe(450); // [100,500] + [700,750]
    expect(t.overlapMs).toBe(250); // engineer [150,400] ran inside the task span
    expect(t.gapMs).toBe(200);
    expect(t.tailMs).toBe(250);
    expect(t.handoffMs).toBe(50);
    expect(t.perToolMs).toEqual({ computerUseRunAutomation: 400, computerUsePressKey: 50 });
    expect(t.toolMs + t.gapMs + t.leadMs! + t.tailMs!).toBe(t.totalMs);
  });
  it("closes unclosed tools at turn end, ignores orphan completions, and is undefined without tools", () => {
    const t = attributeTiming([ev(10, "task", "completed", "x"), ev(100, "task", "started", "y")], 300)!;
    expect(t).toMatchObject({ unclosed: 1, orphanCompleted: 1, toolMs: 200, gapMs: 0, tailMs: 0 });
    expect(attributeTiming([], 100)).toBeUndefined();
  });
  it("pairs same-tool events FIFO per source in a live run, preserving the watchdog/win path", async () => {
    const r = await runBench({ ...fake(onLine(`console.error('[voice] latency task a: tool.started foo +1ms'); setTimeout(()=>console.error('[voice] latency task a: tool.completed foo +2ms'),50);` +
      `setTimeout(()=>{console.error('[voice] automation result: {}'); console.log('assistant: ok'); console.error('[voice] listening')},120);`)),
      prompt: 'go', win2048: true, timeoutMs: 700, readyTimeoutMs: 2000, graceMs: 300 });
    expect(r.timing).toBeDefined();
    expect(r.timing!.unclosed).toBe(0);
    expect(r.timing!.toolMs).toBeGreaterThanOrEqual(40);
    expect(r.timing!.perToolMs.foo).toBe(r.timing!.toolMs);
  });
});
