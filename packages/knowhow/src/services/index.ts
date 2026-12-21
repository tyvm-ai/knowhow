import { AIClient, Clients } from "../clients";
import { AgentService } from "./AgentService";
import { EventService } from "./EventService";
import { FlagsService } from "./flags";
import { EmbeddingsService } from "./EmbeddingsService";
import { KnowhowSimpleClient } from "./KnowhowClient";
import { McpService } from "./Mcp";
import { S3Service } from "./S3";
import { ToolsService } from "./Tools";
import { CliPluginService, PluginService } from "../plugins/plugins";
import { DockerService } from "./DockerService";
import { SessionManager } from "./SessionManager";
import { TaskRegistry } from "./TaskRegistry";
import { MediaProcessorService } from "./MediaProcessorService";
import { BehaviorsService } from "./BehaviorsService";
import { RuntimeReloadService } from "./RuntimeReloadService";
import { ExtensionsService } from "./ExtensionsService";

import { ConversionService } from "./conversion/ConversionService";
import { TracingService } from "./TracingService";
import { SecretsService } from "./secrets/SecretsService";
import { getConfigSync } from "../config";

export * from "./AgentService";
export * from "./InteractiveAgentRuntime";
export * from "./EventService";
export * from "./flags";
export * from "./EmbeddingsService";
export * from "./S3";
export * from "./Tools";
export * from "./toolPolicy";
export * from "./toolRules";
export * from "./toolRulesLoader";
export * from "./LazyToolsService";
export * from "./MinimalToolsService";
export * as MCP from "./Mcp";
export * from "./EmbeddingService";
export * from "./DockerService";
export * from "./MediaProcessorService";
export * from "./SessionManager";
export * from "./TaskRegistry";
export * from "./toolAllowlist";
export {
  AgentTaskService,
  agentTasks,
  getAgentTaskService,
} from "./AgentTaskService";
export type {
  AgentTaskStatus,
  AgentTaskLocation,
  LiveAgent as AgentTaskLiveAgent,
  RegisterOptions as AgentTaskRegisterOptions,
  StatusPatch as AgentTaskStatusPatch,
  StatusListener as AgentTaskStatusListener,
} from "./AgentTaskService";
export * from "./SyncedAgentWatcher";
export * from "./watchers";
export { Clients } from "../clients";
export * from "../util/Trace";
export { TracingService } from "./TracingService";
export type { TracerImpl, SpanHandle } from "./TracingService";
export * from "./conversion";
export * from "./RuntimeReloadService";
export * from "./ExtensionsService";
export { BehaviorsService } from "./BehaviorsService";
export * from "./secrets";

let Singletons = {} as {
  Tools: ToolsService;
  Events: EventService;
  Agents: AgentService;
  Tracing: typeof TracingService;
  Embeddings: EmbeddingsService;
  Flags: FlagsService;
  Mcp: McpService;
  AwsS3: S3Service;
  Docker: DockerService;
  knowhowApiClient: KnowhowSimpleClient;
  Plugins: PluginService;
  Clients: AIClient;
  MediaProcessor: MediaProcessorService;
  Conversion: ConversionService;
  Behaviors: BehaviorsService;
  RuntimeReload: RuntimeReloadService;
  Extensions: ExtensionsService;
  Secrets: SecretsService;
};

export const services = (): typeof Singletons => {
  if (Object.keys(Singletons).length === 0) {
    const Tools = new ToolsService();
    const Events = new EventService();
    const Agents = new AgentService(Tools, Events);
    const MediaProcessor = new MediaProcessorService(Clients);
    const Behaviors = new BehaviorsService();
    const Secrets = new SecretsService({ watchUnlockedGroups: true });
    try {
      // Opt-out: `"redactSecrets": false` in knowhow.json (or KNOWHOW_REDACT_SECRETS=0).
      const config = getConfigSync();
      if (config?.redactSecrets === false) {
        Secrets.redactor.setEnabled(false);
      }
      if (Array.isArray(config?.redactIgnore)) Secrets.redactor.ignore(config.redactIgnore);
    } catch {
      // no config: keep redaction on
    }
    Clients.setSecrets(Secrets);
    const Conversion = new ConversionService(Clients, MediaProcessor);
    const Plugins = new CliPluginService({
      Agents,
      Events,
      Tools,
      Clients,
    });

    Singletons = {
      Agents,
      AwsS3: new S3Service(),
      Tracing: TracingService,
      Clients,
      Docker: new DockerService(),
      Events,
      Embeddings: new EmbeddingsService(),
      Flags: new FlagsService(),
      Mcp: new McpService(Secrets),
      MediaProcessor,
      Conversion,
      Plugins,
      Tools,
      knowhowApiClient: new KnowhowSimpleClient(),
      Behaviors,
      RuntimeReload: new RuntimeReloadService(),
      Extensions: new ExtensionsService(),
      Secrets,
    };

    Singletons.Tools.setContext({
      Agents,
      Events,
      Plugins,
      Clients,
      Behaviors,
      Extensions: Singletons.Extensions,
      Secrets,
    });
  }

  return Singletons;
};
