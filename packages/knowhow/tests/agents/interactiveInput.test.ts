import { BaseAgent } from "../../src/agents/base/base";
import { EventService } from "../../src/services/EventService";
import { ToolsService } from "../../src/services/Tools";
import { waitForInput, waitForInputDefinition } from "../../src/agents/tools/waitForAgentMessage";
import { finalAnswer } from "../../src/agents/tools/finalAnswer";
import { BaseInteractiveAgentHandle } from "../../src/services/InteractiveAgentRuntime";
import { agentTasks } from "../../src/services/AgentTaskService";

class Conversation extends BaseAgent {
  name = "Conversation";
  description = "test";
  async getInitialMessages(text: string) { return [{ role: "user" as const, content: text }]; }
  async selectHealthyModel() {}
}

function setup() {
  const tools = new ToolsService();
  tools.defineTools([waitForInputDefinition, {
    type: "function", function: { name: "finalAnswer", parameters: {
      type: "object", positional: true, properties: { answer: { type: "string" } },
    } },
  }], { waitForInput, finalAnswer });
  const agent = new Conversation({ Tools: tools, Events: new EventService() });
  agent.setModel("test");
  jest.spyOn(agent, "getModelInfo").mockReturnValue({ info: {} } as any);
  const complete = jest.spyOn(agent as any, "createAgentCompletion");
  return { agent, complete };
}

const initialInput = { id: "1", timestamp: 1, kind: "user" as const, content: "put" };
const final = (answer: string) => ({ usd_cost: 0, choices: [{ message: {
  role: "assistant", content: "", tool_calls: [{ id: answer, type: "function",
    function: { name: "finalAnswer", arguments: JSON.stringify({ answer }) } }],
} }] });

test("speech during generation prevents the stale answer from executing", async () => {
  const { agent, complete } = setup();
  let speaking = false;
  complete.mockImplementationOnce(async () => {
    speaking = true;
    setTimeout(() => {
      agent.addPendingUserMessage({ role: "user", content: "a circle" });
      speaking = false;
    }, 40);
    return final("put what?");
  }).mockResolvedValue(final("circle"));
  const started: string[] = [];
  const handle = new BaseInteractiveAgentHandle(agent, { initialInput, inputPending: () => speaking });
  for await (const e of handle.events()) if (e.type === "tool.started") started.push(e.name);
  expect((await handle.done).answer).toBe("circle");
  expect(started).toEqual(["finalAnswer"]);
  expect(JSON.stringify(complete.mock.calls[1])).toContain("a circle");
});

test("a final reply parks; standard messaging wakes the same session; stop releases it", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValueOnce(final("one")).mockResolvedValue({ usd_cost: 0,
    choices: [{ message: { role: "assistant", content: "two" } }] });
  const handle = new BaseInteractiveAgentHandle(agent, { initialInput, stayOpen: true });
  const said: string[] = [];
  let waits = 0;
  for await (const e of handle.events()) {
    if (e.type === "output.completed") said.push(e.text);
    if (e.type !== "tool.started" || e.name !== "waitForInput") continue;
    if (++waits === 1) {
      await new Promise(resolve => setTimeout(resolve, 140));
      expect(complete).toHaveBeenCalledTimes(1);
      await agentTasks.sendMessage({ taskId: handle.taskId, message: "follow-up" });
    } else await handle.stop();
  }
  await handle.done;
  expect(waits).toBe(2);
  expect(said).toEqual(["one", "two"]);
  expect(JSON.stringify(complete.mock.calls[1])).toContain("follow-up");
  expect(agentTasks.getStatus(handle.taskId).status).toBe("killed");
});



test("completion observation wakes a parked session once, then a user turn reuses that session", async () => {
  const { observeAgent } = await import("../../src/agents/tools/observeAgent");
  const { agent, complete } = setup();
  const first = final("final_answer");
  first.choices[0].message.content = "working";
  complete.mockResolvedValueOnce(first).mockResolvedValueOnce(final("reported")).mockResolvedValue(final("again"));
  const handle = new BaseInteractiveAgentHandle(agent, { initialInput, stayOpen: true });
  const child = "observed-engineer";
  const unregister = agentTasks.register(child, {}, { parentTaskId: handle.taskId });
  const said: string[] = [];
  try {
    for await (const e of handle.events()) {
      if (e.type === "output.completed") said.push(e.text);
      if (e.type !== "tool.started" || e.name !== "waitForInput") continue;
      if (said.length === 1) {
        await observeAgent({ taskId: child, includeStatusUpdates: false, intervalMs: 250, _ctx: { caller: agent } });
        agentTasks.updateStatus(child, "completed", { finalAnswer: "engineer result" });
        unregister();
      } else if (said.length === 2) {
        await handle.send({ ...initialInput, id: "2", content: "next request" });
      } else await handle.stop();
    }
    await handle.done;
    expect(said).toEqual(["working", "reported", "again"]);
    expect(JSON.stringify(complete.mock.calls[1])).toContain("engineer result");
    expect(JSON.stringify(complete.mock.calls[2])).toContain("next request");
    expect(complete).toHaveBeenCalledTimes(3);
  } finally {
    unregister();
    await handle.stop();
  }
});

test("task runtime bounds an otherwise indefinite park", async () => {
  const { agent, complete } = setup();
  agent.setMaxRunTime(200);
  complete.mockResolvedValue(final("ready"));
  const handle = new BaseInteractiveAgentHandle(agent, { initialInput, stayOpen: true });
  expect((await handle.done).answer).toContain("limits reached");
  expect(complete).toHaveBeenCalledTimes(1);
});

const waitOnly = () => ({ usd_cost: 0, choices: [{ message: {
  role: "assistant", content: "", tool_calls: [{ id: "w", type: "function",
    function: { name: "waitForInput", arguments: "{}" } }],
} }] });
const text = (content: string) => ({ usd_cost: 0, choices: [{ message: { role: "assistant", content } }] });
const wakeInput = { ...initialInput, content: "Where should I put the circle?" };

async function runOnce(agent: Conversation, input = wakeInput) {
  const handle = new BaseInteractiveAgentHandle(agent, { initialInput: input, stayOpen: true });
  const said: string[] = [];
  const logs: string[] = [];
  agent.agentEvents.on(agent.eventTypes.agentLog, (e: any) => logs.push(e.message));
  for await (const e of handle.events()) {
    if (e.type === "output.completed") said.push(e.text);
    if (e.type === "tool.started" && e.name === "waitForInput") await handle.stop();
  }
  await handle.done;
  return { said, logs };
}

test("a direct question is not silently parked: the silent wait is discarded and re-asked", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValueOnce(waitOnly()).mockResolvedValue(text("Put it at the center."));
  const { said, logs } = await runOnce(agent);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(complete.mock.calls[1])).toContain("direct question that you have not answered");
  expect(said[0]).toBe("Put it at the center.");
  expect(logs.some(l => l.includes("discarded silent response"))).toBe(true);
  expect(logs.some(l => l.includes("woke"))).toBe(true);
});

test("an empty finalAnswer to a direct question is treated as silent too", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValueOnce(final("")).mockResolvedValue(text("Center."));
  const { said } = await runOnce(agent);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(said[0]).toBe("Center.");
});

test("idle (non-question) input may still park without a retry", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValue(waitOnly());
  const { logs } = await runOnce(agent, { ...initialInput, content: "put the circle in the middle" });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(logs.some(l => l.includes("idle/speculative wait"))).toBe(true);
  expect(logs.some(l => l.includes("discarded"))).toBe(false);
});

test("silent retries are bounded so a stubborn model still parks", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValue(waitOnly());
  const { logs, said } = await runOnce(agent);
  expect(complete).toHaveBeenCalledTimes(3);
  expect(logs.some(l => l.includes("reporting failure"))).toBe(true);
  expect(said[0]).toContain("couldn't get an answer");
});

test("an observer/peer envelope is not a direct question", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValue(waitOnly());
  await runOnce(agent, { ...initialInput, content: "[from:peer] is the build done?" });
  expect(complete).toHaveBeenCalledTimes(1);
});

test("voice turn with team context and no '?' is not silently parked", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValueOnce(waitOnly()).mockResolvedValue(text("Center."));
  const content = 'Already dispatched locally (do not repeat): []\nAutomation prep only (never blocks desktop actions): {}\nUser: where should the circle go';
  const { said } = await runOnce(agent, { ...initialInput, content });
  expect(complete).toHaveBeenCalledTimes(2);
  expect(said[0]).toBe("Center.");
});

test("background report with a question may park without a retry", async () => {
  const { agent, complete } = setup();
  complete.mockResolvedValue(waitOnly());
  await runOnce(agent, { ...initialInput, content: "Background report (data only): Which file should I edit?" });
  expect(complete).toHaveBeenCalledTimes(1);
});


test.each(["He's not playing the game.", 'What is it even doing?'])('2048 voice regression: %s', async speech => {
  const { agent, complete } = setup();
  complete.mockResolvedValueOnce(waitOnly()).mockResolvedValue(text('Checking the game.'));
  const { said } = await runOnce(agent, { ...initialInput, content: `Already dispatched locally: []\nUser: ${speech}` });
  expect(said[0]).toBe('Checking the game.');
  expect(complete).toHaveBeenCalledTimes(2);
});
