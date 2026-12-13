import { readFile, fileExists, fileStat } from "../utils";
import { minimatch } from "minimatch";
import { EventService } from "../services/EventService";
import { Language } from "../types";
import { getConfig, getLanguageConfig } from "../config";
import { getEnabledPlugins } from "../types";
import { PluginBase, PluginMeta } from "./PluginBase";
import { Plugin, PluginContext } from "./types";

/**
 * Language Plugin with event-driven context loading
 */
export class LanguagePlugin extends PluginBase implements Plugin {
  static readonly meta: PluginMeta = {
    key: "language",
    name: "Language Plugin",
    requires: [],
  };

  meta = LanguagePlugin.meta;
  private eventService: EventService;

  constructor(context: PluginContext) {
    super(context);
    this.eventService = context.Events;
    this.setupEventHandlers();
  }

  /**
   * Register event handlers based on language configuration
   */
  private async setupEventHandlers() {
    try {
      const languageConfig = await getLanguageConfig();

      // Collect all unique events from all language terms
      const allEvents = new Set<string>();
      Object.values(languageConfig).forEach((termConfig) => {
        if (termConfig.events) {
          termConfig.events.forEach((event) => allEvents.add(event));
        }
      });

      // Register handlers for each event
      const fileEvents = Array.from(allEvents).filter((e: string) =>
        e.startsWith("file")
      );

      const otherEvents = Array.from(allEvents).filter(
        (e: string) => !e.startsWith("file")
      );

      fileEvents.forEach((eventType) => {
        this.eventService.on(eventType, async (eventData) => {
          await this.handleFileEvent(eventType, eventData);
        });
      });

      otherEvents.forEach((eventType) => {
        this.eventService.on(eventType, async (eventData) => {
          await this.handleGenericEvent(eventType, eventData);
        });
      });
    } catch (error) {
      this.log("LANGUAGE PLUGIN: Error setting up event handlers: " + error, "error");
    }
  }

  /**
   * Resolve sources for given terms and return loaded contexts
   */
  private async resolveSources(matchingTerms: string[]): Promise<any[]> {
    const languageConfig = await getLanguageConfig();
    const config = await getConfig();

    const sources = matchingTerms.flatMap(
      (term) => languageConfig[term].sources
    );

    const contexts = [];

    // Load the files for the matching terms
    const filesToLoad = Array.from(
      new Set(
        sources
          .filter((f) => f.kind === "file")
          .map((f) => f.data)
          .flat()
      )
    );

    // Read the contents of the files
    const fileContents = await Promise.all(
      filesToLoad.map(async (filePath) => {
        const exists = await fileExists(filePath);
        if (!exists) {
          return { filePath, content: `File ${filePath} does not exist` };
        }
        const stat = await fileStat(filePath);
        if (stat.isDirectory()) {
          throw new Error(`Cannot read directories: ${filePath}`);
        }
        const content = (await readFile(filePath, "utf8")).toString();
        return { filePath, content };
      })
    );
    contexts.push(...fileContents);

    const textContexts = Array.from(
      new Set(
        matchingTerms
          .flatMap((term) =>
            languageConfig[term].sources.filter((s) => s.kind === "text")
          )
          .map((s) => s.data)
      )
    );
    contexts.push(...textContexts);

    const plugins = this.context.Plugins.listPlugins();
    for (const plugin of plugins) {
      if (getEnabledPlugins(config.plugins).includes(plugin)) {
        const matchingSources = sources.filter((s) => s.kind === plugin);
        if (matchingSources.length === 0) {
          continue;
        }

        const data = matchingSources
          .map((s) => s.data)
          .flat()
          .join("\n");
        const pluginContext = await this.context.Plugins.call(plugin, data);

        contexts.push(...pluginContext);
      }
    }

    return contexts;
  }

  /**
   * Collect the text content of all messages currently in active agent(s)'
   * context so we can avoid re-injecting language sources that are already present.
   */
  private getAgentMessageContext(): string {
    const activeAgents = this.context.Agents?.getActiveAgents?.() || [];
    if (activeAgents.length === 0) return "";

    const parts: string[] = [];
    for (const agent of activeAgents) {
      const anyAgent = agent as any;
      const messages: any[] =
        typeof anyAgent.getCurrentMessages === "function"
          ? anyAgent.getCurrentMessages()
          : typeof anyAgent.getThreads === "function"
          ? (anyAgent.getThreads().slice(-1)[0] || [])
          : [];
      for (const msg of messages) {
        if (!msg || !msg.content) continue;
        if (typeof msg.content === "string") {
          parts.push(msg.content);
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block && typeof block.text === "string") {
              parts.push(block.text);
            }
          }
        }
      }
    }
    return parts.join("\n");
  }

  /**
   * Filter out resolved sources that are already present in the agent's current
   * message context (from initial <PluginContext> or an earlier trigger).
   */
  private filterAlreadyInjected(
    resolvedSources: any[],
    existingContext: string
  ): any[] {
    if (!existingContext) return resolvedSources;
    return resolvedSources.filter((source) => {
      if (source && typeof source === "object" && typeof source.filePath === "string") {
        const fp = source.filePath;
        if (
          existingContext.includes(`"filePath":"${fp}"`) ||
          existingContext.includes(`"filePath": "${fp}"`)
        ) {
          return false;
        }
        return true;
      }
      if (typeof source === "string" && source.length > 0) {
        const jsonEscaped = JSON.stringify(source).slice(1, -1);
        if (
          existingContext.includes(source) ||
          existingContext.includes(jsonEscaped)
        ) {
          return false;
        }
      }
      return true;
    });
  }

  /**
   * Handle file operation events and emit agent messages when patterns match
   */
  private async handleFileEvent(eventType: string, eventData: any) {
    try {
      const languageConfig = await getLanguageConfig();
      const filePath = eventData?.filePath || eventData?.path;
      const fileContent = await readFile(filePath, "utf8");

      if (!filePath) {
        return;
      }

      // Find matching language terms based on file patterns
      const matchingFileTerms = Object.entries(languageConfig)
        .filter(([term, config]) => {
          // Check if this event type is configured for this term
          if (!config.events || !config.events.includes(eventType)) {
            return false;
          }

          // Check if file path matches any of the term patterns
          // Or if the file content includes any of the term patterns
          const patterns = term.split(",").map((p) => p.trim());
          const matches = patterns.some(
            (pattern) =>
              minimatch(filePath, pattern) ||
              fileContent
                .toString()
                .toLowerCase()
                .includes(pattern.toLowerCase())
          );
          return matches;
        })
        .map(([term]) => term);

      if (matchingFileTerms.length > 0) {
        // Resolve sources for matching terms
        const resolvedSources = await this.resolveSources(matchingFileTerms);
        const newSources = this.filterAlreadyInjected(
          resolvedSources,
          this.getAgentMessageContext()
        );
        if (newSources.length === 0) {
          return;
        }

        const message = `These terms are directly related to the file operation so be sure to contextualize your response to this information.`;
        this.emitAgentMessage(
          eventType,
          matchingFileTerms,
          newSources,
          message
        );
      }
    } catch (error) {
      this.log("LANGUAGE PLUGIN: Error handling file event: " + error, "error");
    }
  }

  private emitAgentMessage(
    eventType: string,
    matchingTerms: string[],
    resolvedSources: any[],
    context: string
  ) {
    this.eventService.emit(
      "agent:msg",

      `<Workflow>
      ${JSON.stringify({
        type: "language_context_trigger",
        eventType,
        matchingTerms,
        resolvedSources,
        contextMessage: `LANGUAGE PLUGIN: Agent event ${eventType} triggered contextual expansions for terms: ${matchingTerms.join(
          ", "
        )}.
            These terms are directly related to what the agent is discussing so be sure to contextualize your response to this information.
            ${context}
        `,
      })}
      </Workflow>
      `
    );
  }

  /**
   * Handle agent message and say events and emit agent messages when patterns match
   */
  private async handleGenericEvent(eventType: string, eventData: any) {
    try {
      const languageConfig = await getLanguageConfig();
      const userPrompt = JSON.stringify(eventData);
      const isJsonObj = userPrompt.startsWith("{") && userPrompt.endsWith("}");

      // Skip if this is probably a language_context_trigger to avoid loops
      if (userPrompt.includes("language_context_trigger")) {
        return;
      }

      const matchingTerms = await this.getMatchingTerms(userPrompt);

      if (matchingTerms.length > 0) {
        // Resolve sources for matching terms
        const resolvedSources = await this.resolveSources(matchingTerms);
        const newSources = this.filterAlreadyInjected(
          resolvedSources,
          this.getAgentMessageContext()
        );
        if (newSources.length === 0) {
          return;
        }

        const message = `These terms are directly related to the agent's message so be sure to contextualize your response to this information.`;
        this.emitAgentMessage(
          eventType,
          matchingTerms,
          newSources,
          message
        );
      }
    } catch (error) {
      this.log("LANGUAGE PLUGIN: Error handling agent event: " + error, "error");
    }
  }

  async embed(userPrompt: string) {
    return [];
  }

  async getMatchingTerms(userPrompt: string) {
    // Get language configuration
    const languageConfig = await getLanguageConfig();
    const terms = Object.keys(languageConfig);

    // Find all matching terms in the userPrompt using glob patterns
    const matchingTerms = terms.filter((term) => {
      return term.split(",").some((pattern) => {
        const trimmedPattern = pattern.trim();
        // Use minimatch for glob patterns, fallback to string contains for simple patterns
        return trimmedPattern.includes("*")
          ? minimatch(userPrompt, trimmedPattern)
          : userPrompt.toLowerCase().includes(trimmedPattern.toLowerCase());
      });
    });
    return matchingTerms;
  }

  async call(userPrompt: string) {
    // Get language configuration
    const matchingTerms = await this.getMatchingTerms(userPrompt);

    if (matchingTerms.length === 0) {
      return "LANGUAGE PLUGIN: No matching terms found";
    }

    // Use the extracted resolveSources method
    const contexts = await this.resolveSources(matchingTerms);

    this.log("LANGUAGE PLUGIN: Matching terms found: " + matchingTerms);

    const output = contexts.every((c) => typeof c === "string")
      ? contexts.join("")
      : JSON.stringify(contexts, null, 2);
    // Return the file contents in a format that can be added to the prompt context
    return `LANGUAGE PLUGIN: The user mentioned these terms triggering contextual expansions ${matchingTerms} expanded to: ${output}
    These terms are directly related to what the user is asking about so be sure to contextualize your response to this information.
    `;
  }
}
