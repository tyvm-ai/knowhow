/**
 * Installs the conversationalist's team tools on ONE interactive agent instance.
 *
 * Core wiring: `AgentService.startInteractive` hands the agent the process-wide
 * ToolsService singleton and then calls `options.configure(agent)`. Adding tools
 * straight to `agent.tools` would therefore leak the voice controls to every
 * other agent. So the tools go on a task-scoped copy of the service that is
 * assigned to `agent.tools` only.
 */

import { replyLayoutTool } from './replyLayout';
import { launchReviews } from './sourceReview';
import { AutomationHandoff, checkLaunch } from './automationHandoff';
import { AutomationPolicy, findAutomationPolicy } from './automationPolicy';
import { CaptureNotice, Review, watchRun } from './performanceReview';

export interface VoiceTeamControls {
  trace?(message: string): void;
  handoff?(): AutomationHandoff | undefined;
  /** Optional adapter policies overriding the global registry (see automationPolicy.ts). */
  policies?: readonly AutomationPolicy[];
  review?(review: Review): void;
  captureNotice?(report: CaptureNotice): void;
  layout?(args: Record<string, unknown>): unknown;
  fast(phrase: string): Promise<string>;
  commands(query: string, offset: number): string;
  engineer(request: string): Promise<string>;
  status(): string;
  cancel(): Promise<string>;
}

const SCOPED = Symbol.for("knowhow.voiceTeamTools.scopedTools");

/** Copy mutable registries so registrations on the copy never reach the shared service. */
export function scopeTools(base: any): any {
  if (base[SCOPED]) return base;
  const scoped = Object.create(base);
  for (const key of Object.getOwnPropertyNames(base)) {
    const value = base[key];
    if (Array.isArray(value)) scoped[key] = value.slice();
    else if (value instanceof Set) scoped[key] = new Set(value);
    else if (value instanceof Map) scoped[key] = new Map(value);
    else if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      scoped[key] = { ...value };
    }
  }
  Object.defineProperty(scoped, SCOPED, { value: true });
  return scoped;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

/**
 * Builds generic run telemetry from a computerUseRunAutomation summary. Fails closed
 * (returns undefined) for malformed, dry-run, errored or mismatched summaries.
 * Adapter-specific extras come only from a registered AutomationPolicy.
 */
export function automationTelemetry(result: unknown, expectedName: string, policies?: readonly AutomationPolicy[]): Record<string, unknown> | undefined {
  const summary = typeof result === 'string' ? JSON.parse(result) : result as any;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return undefined;
  if (typeof expectedName !== 'string' || (summary.stopped === 'manual' && summary.scriptStopped === false)) return undefined;
  if (summary.name !== expectedName || summary.dryRun !== false) return undefined;
  if (summary.error !== undefined && summary.error !== null) return undefined;
  if (!Array.isArray(summary.logs)) return undefined;
  const { name, elapsedMs, actionCount } = summary;
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(actionCount)) return undefined;
  const data = summary.logs.map((entry: any) => entry?.data);
  const end = [...data].reverse().find((d: any) => d && typeof d === 'object' && d.stop);
  const profileRaw = [...data].reverse().find((d: any) => d && typeof d === 'object' && d.profile != null)?.profile;
  const profile = typeof profileRaw === 'string' ? profileRaw.slice(0, 200)
    : profileRaw && typeof profileRaw === 'object' && !Array.isArray(profileRaw)
      ? Object.fromEntries(Object.entries(profileRaw)
        .filter(([, v]) => typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string')
        .slice(0, 20)) : undefined;
  let extras: Record<string, unknown> = {};
  try {
    extras = findAutomationPolicy(name, policies)?.telemetryExtras?.(data, end) ?? {};
  } catch { /* Adapter extras are optional; generic telemetry still applies. */ }
  const defined = Object.fromEntries(Object.entries(extras).filter(([, v]) => v !== undefined));
  return {
    name, dryRun: false, elapsedMs, actionCount, stop: end?.stop ?? summary.stopped, ...defined,
    ...(profile !== undefined ? { profile } : {}),
  };
}

export function installVoiceTeamTools(agent: any, controls: VoiceTeamControls): void {
  if (!agent || !agent.tools) throw new Error("installVoiceTeamTools: agent has no tools service");
  const tools = scopeTools(agent.tools);
  if (controls.handoff) {
    tools.registerWrapper('computerUseRunAutomation', async (run, args) => {
      const report = controls.handoff();
      await checkLaunch(report, args[0], args[2], () =>
        tools.getFunction('computerUseGetActiveBrowserTab')(), controls.policies);
      const snapshot = launchReviews.get(report!);
      snapshot?.assertCurrent();
      let succeeded: boolean | undefined = false;
      try {
        const result = await watchRun(run, args, controls.review ?? (() => {}), controls.captureNotice, controls.trace, controls.policies);
        try {
          const summary = typeof result === 'string' ? JSON.parse(result) : result as any;
          const telemetry = automationTelemetry(summary, args[0], controls.policies);
          if (summary?.stopped === 'manual' && summary.scriptStopped === false && !summary.error) {
            succeeded = undefined; // Operator cancellation neither certifies nor revokes a review.
          } else if (telemetry?.stop === 'duration' && summary.stopped === 'duration' &&
                     !summary.ranWithoutWindowGate && Number(telemetry.actionCount) > 0) {
            succeeded = undefined; // A bounded observation is not proof of completion.
          } else if (telemetry && !summary.ranWithoutWindowGate && Number(telemetry.actionCount) > 0) {
            succeeded = (summary.stopped === 'completed' || summary.scriptStopped === true) &&
              !/error|fail|stale|unchanged|mismatch|unresolved|invalid|blocked|lost|timeout/i.test(String(telemetry.stop));
          }
          if (telemetry) controls.trace?.(`automation result: ${JSON.stringify(telemetry)}`);
        } catch { /* Diagnostics must never turn a completed action into a retry. */ }
        return result;
      } finally {
        if (succeeded !== undefined) snapshot?.record(succeeded);
      }
    });
  }

  const definitions = [
    ...(controls.layout ? [replyLayoutTool] : []),
    {
      type: "function",
      function: {
        name: "voiceFast",
        description:
          "Dispatch EXACTLY one command-mode action or mode switch ONLY when the user explicitly requests it. Translate intent to a registered phrase with slots filled in. Prefer this over mouse/UI steps: 'move chrome to monitor right', 'snap monitor left full', 'scroll down'. Search voiceCommands for syntax.",
        parameters: {
          type: "object",
          properties: {
            phrase: { type: "string", description: "Concrete command phrase without placeholders, or an explicitly requested mode switch." },
          },
          required: ["phrase"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "voiceCommands",
        description: "Search live command-mode names, descriptions, aliases and patterns before using voiceFast. Read only. Brackets mean optional; replace {name:type} with a value.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords such as monitor, snap, tab, or volume. Omit to browse." },
            offset: { type: "integer", minimum: 0 },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "voiceEngineer",
        description:
          "Delegate automation discovery, source review, building, editing or testing, or send feedback to the running automation engineer. Not for desktop actions or unrelated coding projects.",
        parameters: {
          type: "object",
          properties: {
            request: { type: "string", description: "The task to delegate, or feedback for the running engineer." },
          },
          required: ["request"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "voiceStatus",
        description: "Report the current status of the background engineer.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "voiceCancel",
        description: "Cancel the running background engineer task.",
        parameters: { type: "object", properties: {} },
      },
    },
  ];

  const functions = {
    ...(controls.layout ? { voiceReplyLayout: async (args: any) => controls.layout!(args ?? {}) } : {}),
    voiceFast: async (args: any) => controls.fast(text(args?.phrase, "phrase")),
    voiceCommands: async (args: any) => controls.commands(args?.query ?? "", args?.offset ?? 0),
    voiceEngineer: async (args: any) => controls.engineer(text(args?.request, "request")),
    voiceStatus: async () => controls.status(),
    voiceCancel: async () => controls.cancel(),
  };

  if (typeof tools.addTools !== "function") throw new Error("installVoiceTeamTools: agent.tools.addTools is unavailable");
  tools.addTools(definitions);
  // Rebinding on repeat installs keeps the latest controls.
  if (typeof tools.addFunctions === "function") tools.addFunctions(functions);
  else for (const [name, fn] of Object.entries(functions)) tools.setFunction(name, fn);
  // Lazy services hide tools until enabled; the copy keeps this enablement task-local.
  if (typeof tools.enableTools === "function") tools.enableTools([
    ...Object.keys(functions), "sendAgentMessage", "waitForAgentCompleted",
    "waitForAgentMessage", "listAgents", "observeAgent", "waitForInput", "replyToParent",
  ]);
  agent.tools = tools;
}
