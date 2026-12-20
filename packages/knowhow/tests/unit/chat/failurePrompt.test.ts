jest.mock("../../../src/clients", () => ({ AIClient: jest.fn(), Clients: { setSecrets: jest.fn() } }));

import {
  AgentModule,
  parseFailureChoice,
} from "../../../src/chat/modules/AgentModule";

describe("parseFailureChoice", () => {
  it.each([
    ["c", "continue"],
    [" Continue ", "continue"],
    ["retry", "continue"],
    ["y", "fork"],
    ["YES", "fork"],
    ["fork", "fork"],
    ["n", "skip"],
    ["no", "skip"],
    ["skip", "skip"],
    ["please fix the tests", "other"],
    ["", "other"],
  ])("%j -> %s", (input, expected) => {
    expect(parseFailureChoice(input)).toBe(expected);
  });
});

describe("AgentModule failed-task prompt", () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  function setup(withFork = true) {
    const module: any = new AgentModule();
    module.chatService = { getContext: () => ({}) };
    const fork = jest.fn().mockResolvedValue(undefined);
    if (withFork) module.setForkFailedTaskHandler(fork);
    const resume = jest
      .spyOn(module, "resumeSession")
      .mockResolvedValue(undefined);
    module.offerForkAfterFailure("task-1", new Error("rate limited"));
    return { module: module as AgentModule, fork, resume };
  }

  const printed = () => log.mock.calls.map((c) => c.join(" ")).join("\n");

  it("lists continue, fork and skip options", () => {
    setup();
    const out = printed();
    expect(out).toMatch(/\bc\b.*same task on the same model/);
    expect(out).toMatch(/\by\b.*fork/);
    expect(out).toMatch(/\bn\b.*skip/);
  });

  it("'c' resumes the same task in place without forking", async () => {
    const { module, fork, resume } = setup();
    expect(await module.handleInput("c", {} as any)).toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0][0]).toBe("task-1");
    expect(resume.mock.calls[0][1]).toMatch(/previous attempt stopped/);
    expect(resume.mock.calls[0][1]).not.toContain("rate limited");
    expect(resume.mock.calls[0][2]).toBeUndefined();
    expect(fork).not.toHaveBeenCalled();
    expect(module.getPendingFailedTask()).toBeUndefined();
  });

  it("'y' still forks and does not resume", async () => {
    const { module, fork, resume } = setup();
    expect(await module.handleInput("y", {} as any)).toBe(true);
    expect(fork).toHaveBeenCalledWith("task-1");
    expect(resume).not.toHaveBeenCalled();
  });

  it("'n' skips without resuming or forking", async () => {
    const { module, fork, resume } = setup();
    expect(await module.handleInput("n", {} as any)).toBe(true);
    expect(fork).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(module.getPendingFailedTask()).toBeUndefined();
  });

  it("other input clears the prompt and is treated as a normal message", async () => {
    const { module, fork, resume } = setup();
    expect(await module.handleInput("hello", {} as any)).toBe(false);
    expect(fork).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(module.getPendingFailedTask()).toBeUndefined();
  });

  it("still offers continue when no fork handler is registered", async () => {
    const { module, resume } = setup(false);
    expect(printed()).not.toMatch(/\by\b.*fork/);
    await module.handleInput("c", {} as any);
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
