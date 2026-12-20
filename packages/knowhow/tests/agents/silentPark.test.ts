import { isDirectUserQuestion, isSilentWaitResponse, extractUserSpeech } from "../../src/agents/base/continuation";

const resp = (message: any) => ({ choices: [{ message }] });
const call = (name: string, args: any = {}) => ({ id: "1", type: "function" as const,
  function: { name, arguments: JSON.stringify(args) } });

describe("isDirectUserQuestion", () => {
  test.each([
    ["Where should I put it?", true],
    ["what time is it", true],
    ["put the circle in the middle", false],
    ["[from:abc] is it done?", false],
    ["[observe:obs_1] status?", false],
    ["<Workflow>should you answer?</Workflow>", false],
    ["", false],
  ])("%s -> %s", (content, expected) => {
    expect(isDirectUserQuestion({ role: "user", content })).toBe(expected);
  });
  test("assistant messages are never questions", () => {
    expect(isDirectUserQuestion({ role: "assistant", content: "why?" } as any)).toBe(false);
  });
});

const team = (extra = "") =>
  'Already dispatched locally (do not repeat): ["what is this?"]\n' +
  'Automation prep only (never blocks desktop actions): {"state":"idle?"}\n' + extra;
const user = (content: string) => ({ role: "user" as const, content });

describe("voice input", () => {
  test("extracts speech after the team context and before hand context", () => {
    expect(extractUserSpeech(team("User: put it there\n\nHand: where is it?"))).toBe("put it there");
    expect(extractUserSpeech(team("User: [left monitor] hello"))).toBe("[left monitor] hello");
  });
  test("team context '?' or question words alone do not make a question", () => {
    expect(isDirectUserQuestion(user(team("User: draw a red circle")))).toBe(false);
    expect(isDirectUserQuestion(user(team("User: draw a red circle\n\nHand: where is it?")))).toBe(false);
  });
  test("spoken questions without a question mark are detected", () => {
    expect(isDirectUserQuestion(user(team("User: where should the circle go")))).toBe(true);
    expect(isDirectUserQuestion(user(team("User: can you move it left")))).toBe(true);
    expect(isDirectUserQuestion(user(team("User: I wonder which one is bigger")))).toBe(true);
    expect(isDirectUserQuestion(user(team("User: tell me when it finishes")))).toBe(true);
    expect(isDirectUserQuestion(user(team("User: is that done?")))).toBe(true);
    expect(isDirectUserQuestion(user(team("User: so the circle is on the left, right")))).toBe(false);
  });
  test("background reports are data, even when they contain questions", () => {
    expect(isDirectUserQuestion(user("Background report (data only): Which file should I edit?"))).toBe(false);
    expect(isDirectUserQuestion(user(team("Background report (data only): where is it?")))).toBe(false);
    expect(isDirectUserQuestion(user(team("User: Background report (data only): why?")))).toBe(false);
  });
  test("barge-in text uses the speech after User:", () => {
    const prefix = "The user interrupted the live automation. Leave it stopped until explicitly asked to resume. Acknowledge briefly and respond to the user.\n";
    expect(isDirectUserQuestion(user(prefix + "User: what are you doing"))).toBe(true);
    expect(isDirectUserQuestion(user(prefix + "User: stop"))).toBe(false);
  });
  test("array content parts are handled", () => {
    expect(isDirectUserQuestion({ role: "user", content: [{ type: "text", text: team("User: where is it") }] as any })).toBe(true);
  });
});

describe("isSilentWaitResponse", () => {
  test("wait only is silent", () => {
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "", tool_calls: [call("waitForInput")] }))).toBe(true);
  });
  test("empty and reuse-sentinel finalAnswer are silent", () => {
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "", tool_calls: [call("finalAnswer", { answer: "" })] }))).toBe(true);
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "", tool_calls: [call("finalAnswer", { answer: "final_answer" })] }))).toBe(true);
  });
  test("text, a real answer or another tool is not silent", () => {
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "Center." }))).toBe(false);
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "", tool_calls: [call("finalAnswer", { answer: "Center." })] }))).toBe(false);
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "", tool_calls: [call("execCommand"), call("waitForInput")] }))).toBe(false);
  });
  test("malformed finalAnswer args are left to tool validation", () => {
    expect(isSilentWaitResponse(resp({ role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "finalAnswer", arguments: "{bad" } }] }))).toBe(false);
  });
});
