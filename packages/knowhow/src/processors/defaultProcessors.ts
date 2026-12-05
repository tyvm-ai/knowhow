import type { ToolsService } from "../services/Tools";
import type { MessageProcessor } from "../services/MessageProcessor";
import { Base64ImageProcessor } from "./Base64ImageDetector";
import { CustomVariables } from "./CustomVariables";
import { TokenCompressor } from "./TokenCompressor";
import { ToolResponseCache } from "./ToolResponseCache";
import { XmlToolCallProcessor } from "./XmlToolCallProcessor";
import { HarmonyToolProcessor } from "./HarmonyToolProcessor";
import { GemmaToolProcessor } from "./GemmaToolProcessor";
import { MinimalToolsMessageProcessor } from "./MinimalToolsMessageProcessor";
import { SecretRedactionProcessor } from "./SecretRedactionProcessor";

interface ProcessableAgent {
  tools: ToolsService;
  messageProcessor: MessageProcessor;
}

/**
 * Install the standard message-processor pipeline on an agent:
 *  - Base64ImageProcessor turns tool results that carry images (e.g. computer-use
 *    screenshots returned as `[{type:"image_url",...}]`) into real multimodal
 *    parts instead of leaving megabytes of base64 inside a text tool message.
 *  - ToolResponseCache / TokenCompressor keep large tool outputs out of context.
 *  - Xml/Harmony/Gemma processors normalise model-specific tool-call formats.
 *  - SecretRedactionProcessor runs in every stage (last in post_call) and replaces known
 *    secret values with `[REDACTED:<ref>]` (opt out: KNOWHOW_REDACT_SECRETS=0
 *    or `"redactSecrets": false` in knowhow.json). Pending tool calls are not
 *    rewritten, so commands still execute with the values the model wrote.
 *
 * `setProcessors` replaces each stage, so calling this repeatedly is idempotent.
 * Every entry point that runs an agent loop (CLI chat, interactive/voice
 * sessions, ...) should use this rather than running a bare BaseAgent.
 */
export function applyDefaultMessageProcessors(agent: ProcessableAgent): void {
  const tools = agent.tools;
  const caching = [
    new ToolResponseCache(tools).createProcessor(),
    new TokenCompressor(tools).createProcessor((msg) =>
      Boolean(msg.role === "tool" && msg.tool_call_id)
    ),
  ];
  const customVariables = new CustomVariables(tools);
  const redaction = new SecretRedactionProcessor();

  agent.messageProcessor.setProcessors("initial_call", [
    redaction.createProcessor(),
  ]);
  agent.messageProcessor.setProcessors("pre_call", [
    redaction.createProcessor(),
    new Base64ImageProcessor(tools).createProcessor(),
    ...caching,
    customVariables.createProcessor(),
  ]);
  agent.messageProcessor.setProcessors("post_call", [
    new XmlToolCallProcessor().createProcessor(),
    new HarmonyToolProcessor().createProcessor(),
    new GemmaToolProcessor().createProcessor(),
    // Last, so tool calls parsed from text above are left intact for execution.
    redaction.createProcessor({ skipPendingToolCalls: true }),
  ]);
  agent.messageProcessor.setProcessors("pre_tools", [
    new MinimalToolsMessageProcessor().createProcessor(),
  ]);
  agent.messageProcessor.setProcessors("post_tools", [
    redaction.createProcessor(),
    new Base64ImageProcessor(tools).createProcessor(),
    ...caching,
    customVariables.createRepetitionHintProcessor(),
  ]);
}
