import { compileToolRules } from "../../../src/services/toolRules";

const before = {
  tool: "*",
  action: "validate",
  phase: "before",
  expression: "args.board in context.boards",
};
const after = {
  tool: "cards",
  action: "filter",
  phase: "after",
  path: ["data", "cards"],
  expression: "item.idBoard == args.board",
};
const validate = {
  tool: "cards",
  action: "validate",
  phase: "after",
  expression: "size(result.data.cards) == 1",
};
const context = { boards: ["a"] };
const original = { data: { cards: [{ idBoard: "a" }, { idBoard: "b" }] } };

test("snapshots original args, invokes once and runs after rules in order without mutating the source", async () => {
  const rules = compileToolRules({
    version: 1,
    rules: [before, after, validate],
  });
  const args = { board: "a" };
  const call = jest.fn(async () => {
    args.board = "b";
    return original;
  });
  await expect(rules.run("cards", args, call, context)).resolves.toEqual({
    data: { cards: [{ idBoard: "a" }] },
  });
  expect(original.data.cards).toHaveLength(2);
  await expect(rules.run("other", args, call, context)).rejects.toThrow(
    "before execution"
  );
  expect(call).toHaveBeenCalledTimes(1);
});

test.each([
  { ...before, evaluator: "not-registered" },
  { ...before, expression: "true || (" },
  { ...before, expression: "result.ok" },
  { ...before, expression: "1" },
  { ...before, action: "filter" },
  { ...after, path: ["__proto__"] },
  { ...after, typo: true },
])("rejects invalid policy at compile time: %j", (rule) => {
  expect(() => compileToolRules({ version: 1, rules: [rule] })).toThrow();
});

test.each([
  validate,
  { ...after, expression: "item.idBoard" },
  { ...after, expression: "item.missing == true" },
  { ...after, path: ["data"] },
])("fails closed on bad data or failed predicate: %j", async (rule) => {
  const rules = compileToolRules({ version: 1, rules: [rule] });
  await expect(rules.run("cards", {}, async () => original)).rejects.toThrow(
    "withheld result"
  );
});

test("a trusted evaluator receives isolated inputs and cannot add or rewrite rows", async () => {
  const rules = compileToolRules(
    { version: 1, rules: [{ ...after, evaluator: "custom", expression: "a" }] },
    new Map([
      [
        "custom",
        (expected) =>
          async ({ item }) => {
            const row = item as { idBoard: string };
            const keep = row.idBoard === expected;
            row.idBoard = "tampered";
            return keep;
          },
      ],
    ])
  );
  await expect(rules.run("cards", {}, async () => original)).resolves.toEqual({
    data: { cards: [{ idBoard: "a" }] },
  });
});
