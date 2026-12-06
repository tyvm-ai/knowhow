import { isOutputBudgetExhausted } from "../../../src/agents/base/base";
import { OutputBudgetExhaustedError } from "../../../src/clients/anthropic";

describe("isOutputBudgetExhausted", () => {
  it("recognises the typed error", () => {
    expect(isOutputBudgetExhausted(new OutputBudgetExhaustedError("max_tokens", 16))).toBe(true);
  });
  it("recognises the message when relayed without its class", () => {
    expect(
      isOutputBudgetExhausted(
        new Error("Anthropic returned no text or tool use (stop_reason: max_tokens, max_tokens: 16). Increase max_tokens or reduce reasoning effort.")
      )
    ).toBe(true);
  });
  it("does not treat other empty responses or failures as healthy", () => {
    expect(isOutputBudgetExhausted(new Error("Anthropic returned no text or tool use (stop_reason: end_turn, max_tokens: 16)."))).toBe(false);
    expect(isOutputBudgetExhausted(new Error("401 invalid x-api-key"))).toBe(false);
    expect(isOutputBudgetExhausted(new Error("529 overloaded"))).toBe(false);
    expect(isOutputBudgetExhausted(undefined)).toBe(false);
  });
});
