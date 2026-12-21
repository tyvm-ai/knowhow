import { Worker } from "node:worker_threads";
import { z } from "zod";

const segment = z
  .string()
  .min(1)
  .max(256)
  .refine((key) => !["__proto__", "prototype", "constructor"].includes(key));
const ruleSchema = z
  .object({
    tool: z.string().trim().min(1).max(512),
    phase: z.enum(["before", "after"]),
    action: z.enum(["validate", "filter"]),
    evaluator: z.string().min(1).max(128).default("cel"),
    expression: z.string().trim().min(1).max(4096),
    path: z.array(segment).max(16).optional(),
  })
  .strict()
  .refine((rule) =>
    rule.action === "filter" ? rule.phase === "after" : !rule.path
  );
const documentSchema = z
  .object({
    version: z.literal(1),
    rules: z.array(ruleSchema).max(64),
  })
  .strict();

export type ToolRulesDocument = z.input<typeof documentSchema>;
export interface ToolRuleInput {
  tool: string;
  args: unknown;
  context: Record<string, unknown>;
  result?: unknown;
  item?: unknown;
}
/** Trusted extensions compile a predicate, never a replacement tool or result. */
export type ToolRuleEvaluator = (
  expression: string
) => (input: ToolRuleInput) => boolean | Promise<boolean>;
export interface CompiledToolRules {
  applies(tool: string, phase?: "before" | "after"): boolean;
  run<T>(
    tool: string,
    args: unknown,
    invoke: () => Promise<T>,
    context?: Record<string, unknown>
  ): Promise<T>;
  runMcp: CompiledToolRules["run"];
}

const limits = {
  maxAstNodes: 512,
  maxDepth: 32,
  maxListElements: 128,
  maxMapEntries: 64,
  maxCallArguments: 16,
};
// CEL is ESM-only; use Node's native loader even under CJS transpilers.
const load =
  process.getBuiltinModule?.("module").createRequire(__filename) ?? require;
const celPackage = "@marcbachmann/cel-js";

// Keep regex and comprehension work off the dispatch thread. Only this static
// program is JS; the expression and bindings are always structured-cloned data.
const celWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { library, expression, limits, input, items } = workerData;
  const { Environment } = require(library);
  const env = new Environment({ limits });
  for (const key of Object.keys(input)) env.registerVariable(key, 'dyn');
  if (items) env.registerVariable('item', 'dyn');
  const evaluate = env.parse(expression);
  function decide(bindings) {
    const value = evaluate(bindings);
    if (typeof value !== 'boolean') throw new Error('Expected boolean');
    return value;
  }
  parentPort.postMessage(items ? items.map(item => decide({ ...input, item })) : [decide(input)]);
`;

async function evaluateCel(
  expression: string,
  input: ToolRuleInput,
  items?: unknown[]
): Promise<boolean[]> {
  const worker = new Worker(celWorker, {
    eval: true,
    execArgv: [],
    workerData: {
      library: load.resolve(celPackage),
      expression,
      limits,
      input,
      items,
    },
    resourceLimits: {
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
    },
  });
  let timer: NodeJS.Timeout;
  try {
    return await new Promise<boolean[]>((resolve, reject) => {
      timer = setTimeout(reject, 2000);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("Policy worker exited")));
    });
  } finally {
    clearTimeout(timer!);
    await worker.terminate();
  }
}

function compileCel(rule: z.output<typeof ruleSchema>) {
  const { Environment } = load(
    celPackage
  ) as typeof import("@marcbachmann/cel-js");
  const env = new Environment({ limits });
  for (const key of ["tool", "args", "context"])
    env.registerVariable(key, "dyn");
  if (rule.phase === "after") env.registerVariable("result", "dyn");
  if (rule.action === "filter") env.registerVariable("item", "dyn");
  const check = env.parse(rule.expression).check();
  if (!check.valid || !["bool", "dyn"].includes(check.type!))
    throw new Error("Invalid predicate");
  return (input: ToolRuleInput, items?: unknown[]) =>
    evaluateCel(rule.expression, input, items);
}

function compileExtension(factory: ToolRuleEvaluator, expression: string) {
  const predicate = factory(expression);
  if (typeof predicate !== "function") throw new Error("Invalid evaluator");
  return async (input: ToolRuleInput, items?: unknown[]) => {
    const decisions: boolean[] = [];
    for (const item of items ?? [undefined]) {
      decisions.push(
        await predicate(structuredClone(items ? { ...input, item } : input))
      );
    }
    return decisions;
  };
}

// Filters operate on a private copy and may only remove array entries.
async function filterAt(
  value: unknown,
  path: string[],
  decide: (items: unknown[]) => Promise<boolean[]>
): Promise<unknown> {
  if (!path.length) {
    if (!Array.isArray(value)) throw new Error("Expected array");
    const keep = await decide(value);
    if (
      keep.length !== value.length ||
      keep.some((v) => typeof v !== "boolean")
    )
      throw new Error("Invalid decision");
    return value.filter((_, index) => keep[index]);
  }
  const [key, ...rest] = path;
  if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
    throw new Error("Missing path");
  value[key] = await filterAt(value[key], rest, decide);
  return value;
}

export function compileToolRules(
  document: unknown,
  evaluators?: ReadonlyMap<string, ToolRuleEvaluator>
): CompiledToolRules {
  const parsed = documentSchema.safeParse(document);
  if (!parsed.success) throw new Error("Invalid tool policy document");
  const rules = parsed.data.rules.map((rule, index) => {
    try {
      const decide =
        rule.evaluator === "cel"
          ? compileCel(rule)
          : compileExtension(evaluators?.get(rule.evaluator)!, rule.expression);
      return { ...rule, decide };
    } catch {
      throw new Error(
        `Invalid tool policy predicate or unsupported evaluator at rule ${
          index + 1
        }`
      );
    }
  });
  const compiled: CompiledToolRules = {
    applies(tool, phase) {
      return rules.some(
        (rule) =>
          (rule.tool === tool || rule.tool === "*") &&
          (!phase || rule.phase === phase)
      );
    },
    async runMcp<T>(
      tool: string,
      args: unknown,
      invoke: () => Promise<T>,
      context?: Record<string, unknown>
    ) {
      if (!compiled.applies(tool, "after"))
        return compiled.run(tool, args, invoke, context);
      let json = false;
      const result = await compiled.run(
        tool,
        args,
        async () => {
          const envelope = (await invoke()) as {
            isError?: boolean;
            content?: unknown;
          };
          const content = envelope?.content;
          if (
            envelope?.isError ||
            !Array.isArray(content) ||
            content.length !== 1 ||
            content[0]?.type !== "text" ||
            typeof content[0].text !== "string"
          ) {
            throw new Error("Expected one successful text result");
          }
          const text: string = content[0].text;
          try {
            const decoded: unknown = JSON.parse(text);
            json = true;
            return decoded;
          } catch {
            return text;
          }
        },
        context
      );
      // Never carry through secondary copies in structuredContent or metadata.
      return {
        content: [
          { type: "text", text: json ? JSON.stringify(result) : result },
        ],
      } as T;
    },
    async run<T>(
      tool: string,
      args: unknown,
      invoke: () => Promise<T>,
      context: Record<string, unknown> = {}
    ) {
      const matching = rules.filter(
        (rule) => rule.tool === tool || rule.tool === "*"
      );
      if (!matching.length) return invoke();
      let input: ToolRuleInput;
      try {
        input = structuredClone({ tool, args, context });
        for (const rule of matching) {
          if (rule.phase === "before" && (await rule.decide(input))[0] !== true)
            throw new Error();
        }
      } catch {
        throw new Error("Tool policy denied call before execution");
      }
      const after = matching.filter((rule) => rule.phase === "after");
      if (!after.length) return invoke();
      try {
        input.result = structuredClone(await invoke());
        for (const rule of after) {
          if (rule.action === "filter") {
            input.result = await filterAt(
              input.result,
              rule.path ?? [],
              (items) => rule.decide(input, items)
            );
          } else if ((await rule.decide(input))[0] !== true) throw new Error();
        }
        return input.result as T;
      } catch {
        // A tool error or evaluator exception may itself contain protected data.
        throw new Error("Tool policy withheld result after execution");
      }
    },
  };
  return compiled;
}
