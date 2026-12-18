import { InputQueueManager } from "../../src/utils/InputQueueManager";

/** Minimal readline stand-in: tracks `line` the way Ctrl+U / write() would. */
function makeFakeRl() {
  const rl: any = {
    line: "",
    prompts: [] as string[],
    write: jest.fn((data: any, key?: any) => {
      if (key && key.ctrl && key.name === "u") {
        rl.line = "";
      } else if (typeof data === "string") {
        rl.line += data;
      }
    }),
    setPrompt: jest.fn((p: string) => rl.prompts.push(p)),
    prompt: jest.fn(),
    getCursorPos: jest.fn(() => ({ rows: 0, cols: 0 })),
    close: jest.fn(),
  };
  return rl;
}

describe("InputQueueManager live line", () => {
  let savedRl: any;

  beforeEach(() => {
    savedRl = (InputQueueManager as any).rl;
  });

  afterEach(() => {
    (InputQueueManager as any).rl = savedRl;
  });

  function setup(question = "voice> ") {
    const manager = new InputQueueManager();
    const rl = makeFakeRl();
    (InputQueueManager as any).rl = rl;
    (manager as any).stack = [
      { question, options: [], history: [], resolve: () => {} },
    ];
    return { manager, rl };
  }

  it("returns false and does nothing when no question is pending", () => {
    const manager = new InputQueueManager();
    (InputQueueManager as any).rl = makeFakeRl();
    expect(manager.setLiveLine("hello")).toBe(false);
    expect(manager.getLiveLine()).toBeUndefined();
  });

  it("returns false when there is no readline interface", () => {
    const manager = new InputQueueManager();
    (InputQueueManager as any).rl = null;
    (manager as any).stack = [
      { question: "q", options: [], history: [], resolve: () => {} },
    ];
    expect(manager.setLiveLine("hello")).toBe(false);
  });

  it("replaces the pending line text", () => {
    const { manager, rl } = setup();
    expect(manager.setLiveLine("hello world")).toBe(true);
    expect(rl.line).toBe("hello world");
    expect(manager.getLiveLine()).toBe("hello world");
  });

  it("replaces (not appends to) earlier live text", () => {
    const { manager, rl } = setup();
    manager.setLiveLine("hello");
    manager.setLiveLine("hello world");
    expect(rl.line).toBe("hello world");
  });

  it("reads back user edits made to the line", () => {
    const { manager, rl } = setup();
    manager.setLiveLine("hello wrld");
    rl.line = "hello world"; // user fixed a typo in the terminal
    expect(manager.getLiveLine()).toBe("hello world");
    manager.setLiveLine(`${manager.getLiveLine()} again`);
    expect(rl.line).toBe("hello world again");
  });

  it("keeps the prompt and strips newlines so Enter is not triggered", () => {
    const { manager, rl } = setup("🎤 prompt: ");
    manager.setLiveLine("one\ntwo\r\nthree");
    expect(rl.line).toBe("one two three");
    expect(rl.setPrompt).toHaveBeenLastCalledWith("🎤 prompt: ");
  });

  it("resets history navigation state", () => {
    const { manager } = setup();
    (manager as any).historyIndex = 2;
    (manager as any).savedLineBeforeHistory = "draft";
    manager.setLiveLine("spoken");
    expect((manager as any).historyIndex).toBe(-1);
    expect((manager as any).savedLineBeforeHistory).toBe("");
  });
});
