import { createRemoteTaskForAgent } from "../../src/services/RemoteTaskLink";
import * as config from "../../src/config";

const PARENT = "8ee8aa2d-a2fe-4468-ba74-36770af3be0a";

function mockClient(over: any = {}) {
  return {
    createChatTask: jest.fn(),
    createSessionPlaceholder: jest.fn().mockResolvedValue({ sessionId: "new-session", orgId: "o" }),
    createMessagePlaceholder: jest.fn().mockResolvedValue({ messageId: "new-msg", taskId: "new-task" }),
    ...over,
  } as any;
}

describe("createRemoteTaskForAgent child tasks", () => {
  let errSpy: jest.SpyInstance;
  beforeEach(() => {
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errSpy.mockRestore());

  it("top-level (no parent): creates its own session + message placeholder", async () => {
    const client = mockClient();
    const link = await createRemoteTaskForAgent({ prompt: "hello", client });
    expect(client.createChatTask).not.toHaveBeenCalled();
    expect(client.createSessionPlaceholder).toHaveBeenCalledTimes(1);
    expect(link).toEqual({ sessionId: "new-session", messageId: "new-msg", taskId: "new-task" });
  });

  it("with a parent: attaches a child task to the parent's message/session (no new session)", async () => {
    const client = mockClient({
      createChatTask: jest.fn().mockResolvedValue({
        data: { id: "child-task", messageId: "parent-msg", sessionId: "parent-session", parentTaskId: PARENT },
      }),
    });
    const link = await createRemoteTaskForAgent({
      prompt: "do the sub task",
      parentRemoteTaskId: `remote:${PARENT}`,
      client,
    });
    expect(client.createChatTask).toHaveBeenCalledWith({
      parentTaskId: PARENT,
      prompt: "do the sub task",
    });
    expect(client.createSessionPlaceholder).not.toHaveBeenCalled();
    expect(client.createMessagePlaceholder).not.toHaveBeenCalled();
    expect(link).toEqual({ sessionId: "parent-session", messageId: "parent-msg", taskId: "child-task" });
  });

  it("falls back to a new session when the backend can't link the child (error)", async () => {
    const client = mockClient({
      createChatTask: jest.fn().mockRejectedValue(new Error("Parent task not found")),
    });
    const link = await createRemoteTaskForAgent({ prompt: "x", parentRemoteTaskId: PARENT, client });
    expect(client.createSessionPlaceholder).toHaveBeenCalledTimes(1);
    expect(link.sessionId).toBe("new-session");
  });

  it("falls back when an older backend ignores parentTaskId (no parent link in the response)", async () => {
    const client = mockClient({
      createChatTask: jest.fn().mockResolvedValue({ data: { id: "orphan" } }),
    });
    const link = await createRemoteTaskForAgent({ prompt: "x", parentRemoteTaskId: PARENT, client });
    expect(client.createSessionPlaceholder).toHaveBeenCalledTimes(1);
    expect(link.taskId).toBe("new-task");
  });

  it("an explicit sessionId wins over the parent", async () => {
    const client = mockClient();
    const link = await createRemoteTaskForAgent({
      prompt: "x",
      sessionId: "given-session",
      parentRemoteTaskId: PARENT,
      client,
    });
    expect(client.createChatTask).not.toHaveBeenCalled();
    expect(client.createSessionPlaceholder).not.toHaveBeenCalled();
    expect(link.sessionId).toBe("given-session");
  });
});

describe("createRemoteTaskForAgent worker tagging", () => {
  afterEach(() => jest.restoreAllMocks());

  it("tags the session/message with an explicit workerId", async () => {
    const client = mockClient();
    await createRemoteTaskForAgent({ prompt: "hi", workerId: "w-explicit", client });
    expect(client.createSessionPlaceholder.mock.calls[0][0].workerId).toBe("w-explicit");
    expect(client.createMessagePlaceholder.mock.calls[0][1].metadata.worker).toBe("w-explicit");
  });

  it("falls back to the configured worker.workerId when none is passed", async () => {
    jest.spyOn(config, "getConfig").mockResolvedValue({ worker: { workerId: "w-config" } } as any);
    const client = mockClient();
    await createRemoteTaskForAgent({ prompt: "hi", client });
    expect(client.createSessionPlaceholder.mock.calls[0][0].workerId).toBe("w-config");
    expect(client.createMessagePlaceholder.mock.calls[0][1].metadata.worker).toBe("w-config");
  });

  it("skips tagging when no worker id is available", async () => {
    jest.spyOn(config, "getConfig").mockResolvedValue({} as any);
    const client = mockClient();
    await createRemoteTaskForAgent({ prompt: "hi", client });
    expect(client.createSessionPlaceholder.mock.calls[0][0].workerId).toBeUndefined();
    expect(client.createMessagePlaceholder.mock.calls[0][1].metadata.worker).toBeUndefined();
  });

  it("skips tagging when reading config throws", async () => {
    jest.spyOn(config, "getConfig").mockRejectedValue(new Error("boom"));
    const client = mockClient();
    await createRemoteTaskForAgent({ prompt: "hi", client });
    expect(client.createSessionPlaceholder.mock.calls[0][0].workerId).toBeUndefined();
  });
});

describe("createRemoteTaskForAgent runtime metadata + markRemoteTaskFailed", () => {
  const { markRemoteTaskFailed } = require("../../src/services/RemoteTaskLink");
  let errSpy: jest.SpyInstance;
  beforeEach(() => {
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errSpy.mockRestore());

  it("passes requestedRuntime (not runtime) on a precreated placeholder and drops invalid values", async () => {
    const client = mockClient();
    await createRemoteTaskForAgent({
      prompt: "x",
      requestedRuntime: "codex",
      runtime: "bogus",
      provider: " codex ",
      client,
    });
    const body = client.createMessagePlaceholder.mock.calls[0][1];
    expect(body.requestedRuntime).toBe("codex");
    expect(body.provider).toBe("codex");
    expect(body).not.toHaveProperty("runtime");
    expect(body.metadata.requestedRuntime).toBe("codex");
  });

  it("forwards runtime metadata on child tasks", async () => {
    const client = mockClient({
      createChatTask: jest.fn().mockResolvedValue({
        data: { id: "c", messageId: "m", sessionId: "s", parentTaskId: PARENT },
      }),
    });
    await createRemoteTaskForAgent({
      prompt: "x",
      parentRemoteTaskId: PARENT,
      requestedRuntime: "claude-code",
      client,
    });
    expect(client.createChatTask).toHaveBeenCalledWith({
      parentTaskId: PARENT,
      prompt: "x",
      requestedRuntime: "claude-code",
    });
  });

  it("markRemoteTaskFailed writes a terminal error and never throws", async () => {
    const client: any = { replaceTaskThread: jest.fn().mockResolvedValue({ data: {} }) };
    await markRemoteTaskFailed("remote:" + PARENT, "worker offline", client);
    expect(client.replaceTaskThread).toHaveBeenCalledWith(PARENT, 0, {
      inProgress: false,
      messages: [],
      error: { message: "worker offline", code: "start_failed" },
    });
    const bad: any = { replaceTaskThread: jest.fn().mockRejectedValue(new Error("boom")) };
    await expect(markRemoteTaskFailed(PARENT, "x", bad)).resolves.toBeUndefined();
  });
});
