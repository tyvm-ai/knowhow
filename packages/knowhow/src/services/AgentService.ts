import { randomUUID } from "crypto";
import { AgentSession } from "./stateful/agent/AgentSession";
import { getConfigSync } from "../config";
import { IAgent } from "../agents/interface";
import { EventService } from "./EventService";
import { ToolsService } from "./Tools";
import {
  ToolPolicy,
  ToolPolicyRule,
  assertValidPolicy,
  runWithToolPolicy,
  toToolPolicy,
} from "./toolPolicy";
import { ConfigAgent } from "../agents/configurable/ConfigAgent";
import { TraceAll } from "../util/Trace";
import { AgentContext } from "../agents/base/base";
import { createExternalAgent } from "../agents/external";
import { applyDefaultMessageProcessors } from "../processors/defaultProcessors";
import {
  BaseInteractiveAgentHandle,
  InteractiveAgentHandle,
  StartInteractiveAgentOptions,
  isInteractiveAgent,
} from "./InteractiveAgentRuntime";

/** Builds a fresh agent instance for one task/session. */
export type AgentFactory = (context: AgentContext) => IAgent;

@TraceAll()
export class AgentService {
  /** Template instances: used for listing, descriptions and legacy callers. */
  private agents: Map<string, IAgent> = new Map();
  /** Factories: every task/session gets its own instance (no shared state). */
  private factories: Map<string, AgentFactory> = new Map();
  /** Live per-session instances created via createAgentInstance(). */
  private activeInstances = new Set<IAgent>();
  private interactiveAgents = new Set<string>();
  private agentContext: AgentContext | null = null;

  constructor(private tools: ToolsService, private events: EventService) {
    this.wireUp();
  }

  public wireUp() {
    this.tools.addTool({
      type: "function",
      function: {
        name: "agentCall",
        description: `Allows an agent to ask another agent a question. Useful for getting help from agents that are configured for specific goals.
        ${this.getAgentDescriptions()}`,
        parameters: {
          type: "object",
          positional: true,
          properties: {
            agentName: {
              type: "string",
              description: `The name of the agent to call. Available agents: ${this.listAgents()}`,
            },
            query: {
              type: "string",
              description: `The query to send to the agent`,
            },
            plugins: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional list of context plugin names to run on the query. " +
                "Omitted by default so agent-to-agent calls do not include plugin bloat.",
            },
            policy: {
              type: "object",
              description:
                "Optional tool-call policy for the called agent: {rules:[{tool, workerId?, allow?:[{argName: value | [values] | \"*\"}]}]}. " +
                "Only matching calls are allowed (default deny); it can only narrow any policy already in effect.",
            },
          },
          required: ["agentName", "query"],
        },
      },
    });
    this.events.on("agents:register", (data) => {
      console.log(`Agent registered: ${data.name}`);
      const { name, agent } = data;
      this.registerAgentByName(name, agent);
    });

    this.events.on("agents:call", (data) => {
      console.log(`Agent called: ${data.name}`);
      const { name, query, resolve, reject, policy } = data;
      this.callAgent(name, query, policy).then(resolve).catch(reject);
    });
  }

  /**
   * Register an agent. Pass a factory so each task gets its own instance;
   * without one (e.g. module agents registered as plain instances) the single
   * registered instance is shared by every task.
   */
  public registerAgent(agent: IAgent, factory?: AgentFactory): void {
    this.registerAgentByName(agent.name, agent, factory);
  }

  public registerAgentByName(
    name: string,
    agent: IAgent,
    factory?: AgentFactory
  ): void {
    this.agents.set(name, agent);
    if (factory) this.factories.set(name, factory);
    else this.factories.delete(name);
  }

  /** Register an agent by factory only; a template instance is built for listing. */
  public registerAgentFactory(factory: AgentFactory): IAgent {
    const template = factory(this.getAgentContext());
    this.registerAgent(template, factory);
    return template;
  }

  public hasAgent(name: string): boolean {
    return this.agents.has(name);
  }

  /** True when createAgentInstance(name) returns a new instance per call. */
  public hasAgentFactory(name: string): boolean {
    return this.factories.has(name);
  }

  /**
   * Create a fresh instance of a registered agent for one task/session.
   * Config agents (knowhow.json agents[]) and external runtimes are built from
   * their config each time, so any number of sessions can run concurrently.
   * Agents registered without a factory fall back to the shared instance.
   */
  public createAgentInstance<T extends IAgent = IAgent>(
    name: string,
    context: AgentContext = this.getAgentContext()
  ): T {
    const factory = this.factories.get(name);
    if (factory) {
      const instance = factory(context) as T;
      this.activeInstances.add(instance);
      const cleanup = () => this.activeInstances.delete(instance);
      const events = (instance as any).agentEvents;
      if (events && typeof events.once === "function") {
        events.once("done", cleanup);
        events.once("kill", cleanup);
      }
      return instance;
    }
    return this.getAgent<T>(name);
  }

  /**
   * Return all currently active (in_progress or paused) agent instances,
   * including both factory-created session instances and shared agents.
   */
  public getActiveAgents(): IAgent[] {
    const seen = new Set<IAgent>();
    const active: IAgent[] = [];
    for (const agent of [...this.activeInstances, ...this.agents.values()]) {
      if (seen.has(agent)) continue;
      seen.add(agent);
      const status = (agent as any).status;
      if (status === "in_progress" || status === "paused") {
        active.push(agent);
      }
    }
    return active;
  }

  /**
   * Set the AgentContext that will be used when creating new agent instances.
   * Should be called from cli.ts after all services are wired up (including LazyToolsService).
   */
  public setAgentContext(context: AgentContext): void {
    this.agentContext = context;
  }

  /**
   * Get the current AgentContext. Falls back to a minimal context using this service's
   * own tools/events if none has been explicitly set.
   */
  public getAgentContext(): AgentContext {
    return this.agentContext ?? { Tools: this.tools, Events: this.events };
  }

  public getAgent<T extends IAgent = IAgent>(name: string): T {
    const agent = this.agents.get(name);
    if (!agent) {
      throw new Error(
        `Agent ${name} not found. Options are: ${this.listAgents()}`
      );
    }
    return agent as T;
  }

  public listAgents(): string[] {
    return Array.from(this.agents.keys());
  }

  public getAgentDescriptions() {
    return this.listAgents().map((key) => {
      const agent = this.getAgent(key);
      return `name: ${agent.name} \n description: ${agent.description}`;
    });
  }

  public loadAgentsFromConfig(context: AgentContext) {
    const config = getConfigSync();
    const agents = config.agents || [];

    for (const agent of agents) {
      // The config is the agent's definition: each task builds its own
      // instance from it (createAgentInstance), never one shared instance.
      const factory: AgentFactory = (ctx) =>
        createExternalAgent(agent) ?? new ConfigAgent(agent, ctx);
      try {
        this.registerAgent(factory(context), factory);
      } catch (err: any) {
        // e.g. an external runtime whose module isn't loaded: skip that agent
        // rather than failing the whole session.
        process.stderr.write(
          `⚠️  Skipping agent "${agent.name}": ${err?.message || err}\n`
        );
      }
    }
  }

  /**
   * Start a task-scoped interactive view of a registered BaseAgent. This is
   * the transport primitive used by voice sessions and attached clients.
   */
  public async startInteractive(
    name: string,
    options: StartInteractiveAgentOptions
  ): Promise<InteractiveAgentHandle> {
    // Agents with a factory get a fresh instance per interactive task, so any
    // number can run at once. Shared (factory-less) instances allow only one.
    const shared = !this.hasAgentFactory(name);
    const agent = this.createAgentInstance(name);
    if (!isInteractiveAgent(agent)) {
      throw new Error(`Agent ${name} does not support interactive tasks`);
    }
    if (shared && this.interactiveAgents.has(name)) {
      throw new Error(
        `Agent ${name} already has an interactive task. Wait for it to finish before starting another.`
      );
    }

    if (shared) this.interactiveAgents.add(name);
    try {
      // Voice/attached sessions run the same agent loop as the CLI, so they
      // need the same message processors. Without them, tool results carrying
      // images (computer-use screenshots) are JSON-stringified into a text
      // tool message — megabytes of base64 that overflow the context window.
      if ((agent as any).messageProcessor && (agent as any).tools) {
        applyDefaultMessageProcessors(agent as any);
      }
      options.configure?.(agent);
      return new BaseInteractiveAgentHandle(agent, options, () => {
        this.interactiveAgents.delete(name);
      });
    } catch (error) {
      this.interactiveAgents.delete(name);
      throw error;
    }
  }

  /**
   * Run a registered agent and return both its final answer and the cost it
   * incurred. Returning cost (from the agent's own `getTotalCostUsd()`) lets
   * callers — notably the script sandbox — account subagent spend against a
   * budget. The `answer` string preserves the previous plain-string behavior
   * for consumers that only care about the response.
   */
  public async callAgent(
    name: string,
    query: string,
    policy?: ToolPolicy | ToolPolicyRule[]
  ): Promise<{ answer: string; costUsd: number }> {
    const toolPolicy = policy ? assertValidPolicy(toToolPolicy(policy)) : undefined;
    if (!this.agents.has(name)) {
      return {
        answer: `Agent ${name} not found. Options are: ${this.listAgents()}`,
        costUsd: 0,
      };
    }
    // A fresh instance per call, so concurrent agentCalls don't share state.
    const agent = this.createAgentInstance(name);
    if (this.hasAgentFactory(name) && (agent as any).messageProcessor && (agent as any).tools) {
      applyDefaultMessageProcessors(agent as any);
    }
    // Run inside the (narrowed) policy context: every tool call the agent makes
    // in this async chain is checked by ToolsService.checkToolPolicy.
    const answer = await runWithToolPolicy(toolPolicy, async () => {
      // Only fresh, session-capable agents can safely own an independent inbox.
      if (!this.hasAgentFactory(name) || !isInteractiveAgent(agent)) return agent.call(query);
      const session = AgentSession.createSync({
        taskId: randomUUID(), prompt: query,
        agent: agent as unknown as import("../agents/base/base").BaseAgent,
      });
      try {
        return await session.start();
      } finally {
        await session.close();
      }
    });
    const costUsd =
      typeof (agent as any).getTotalCostUsd === "function"
        ? (agent as any).getTotalCostUsd()
        : 0;
    return { answer, costUsd };
  }
}
