import { Message } from "../clients/types";
import { MessageProcessorFunction } from "../services/MessageProcessor";
import { SecretRedactor, getDefaultRedactor } from "../services/secrets/Redactor";

/**
 * SecretRedactionProcessor
 *
 * Replaces known secret values (env secrets, resolved `env://`/`vault://` refs,
 * unlocked vault groups) and well-known token shapes with `[REDACTED:<ref>]`
 * markers before messages reach the model, the logs, saved sessions or remote
 * sync. It is a safety net behind the redaction in `ToolsService.callTool`:
 * user input, plugin context and values the model typed itself are covered too.
 *
 * Tool calls that are about to execute are left untouched (`skipPendingToolCalls`)
 * so redaction never changes what runs; they are scrubbed on the next stage,
 * after the tools have executed.
 */
export class SecretRedactionProcessor {
  constructor(private redactor: SecretRedactor = getDefaultRedactor()) {}

  createProcessor(opts: { skipPendingToolCalls?: boolean } = {}): MessageProcessorFunction {
    return (_original: Message[], modified: Message[]) => {
      const redactor = this.redactor;
      if (!redactor.enabled || !Array.isArray(modified) || !modified.length) return;

      const last = modified[modified.length - 1];
      if (opts.skipPendingToolCalls && last?.role === "assistant" && last.tool_calls?.length) {
        const { tool_calls, ...rest } = last;
        for (let i = 0; i < modified.length - 1; i++) {
          const r = redactor.redactDeep(modified[i]);
          if (r.count) modified[i] = r.value;
        }
        const r = redactor.redactDeep(rest);
        if (r.count) modified[modified.length - 1] = { ...r.value, tool_calls } as Message;
        return;
      }
      redactor.redactMessagesInPlace(modified);
    };
  }
}
