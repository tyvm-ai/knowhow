import { Message, OutputMessage } from "../../clients/types";

/**
 * Decide whether the agent loop must inject the "you did not call a required
 * tool" nudge before the next turn.
 *
 * Only nag when the model ended its turn with a plain assistant message (no
 * tool calls). After tool results (last role === "tool") the model simply
 * continues; nagging there fired after EVERY tool step and wasted tokens.
 */
export function shouldNagForRequiredTool(
  messages: Pick<Message, "role" | "tool_calls">[]
): boolean {
  const last = messages[messages.length - 1];
  if (!last) {
    return false;
  }
  if (last.role !== "assistant") {
    return false;
  }
  return !(last.tool_calls && last.tool_calls.length > 0);
}

export function buildRequiredToolNag(
  requiredToolNames: string[],
  statusMessage: string,
  lastAssistantContent?: string | null
) {
  const reuseHint = requiredToolNames.some((n) => isFinalAnswerTool(n))
    ? buildFinalAnswerReuseHint(lastAssistantContent)
    : "";
  return `<Workflow>
        This is an automated runtime instruction, not a new user message.
        The original user request remains active. Do not say that the user's
        message was empty, and do not ask the user to repeat the request.

        Your previous response did not terminate the task because it did not
        call one of the required tools: ${JSON.stringify(requiredToolNames)}.
        If your previous response was intended as the final response, call the
        appropriate required tool now with that response. Otherwise, continue
        working on the original request and call an appropriate required tool
        when the task is complete.
${reuseHint}
        <TaskStatus>${statusMessage}</TaskStatus>
        </Workflow>`;
}


/**
 * Sentinel the model can pass as finalAnswer's `answer` to reuse the text of
 * its most recent assistant message instead of repeating it verbatim. This
 * saves the output tokens (and latency) of re-emitting an answer that was
 * already written as content before the required-tool nag.
 */
export const FINAL_ANSWER_REUSE_TOKEN = "final_answer";

/** Plain text of a message's content (string or text parts), trimmed. */
export function messageText(
  message: Pick<Message, "content"> | undefined
): string {
  const content = message?.content as any;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (p?.type === "text" && typeof p.text === "string" ? p.text : ""))
      .join("")
      .trim();
  }
  return "";
}

const REUSE_PATTERN = /^["'`<\[]*\s*(final[_\s-]?answer)\s*["'`>\]]*[.!]*$/i;

/** True when `answer` is the reuse sentinel (e.g. "final_answer", "finalAnswer"). */
export function isFinalAnswerReuse(answer: unknown): boolean {
  return typeof answer === "string" && REUSE_PATTERN.test(answer.trim());
}

/** Route a standalone reuse request through normal tool validation and completion. */
export function normalizePlainFinalAnswer(message: OutputMessage): OutputMessage {
  if (message.role !== "assistant" || message.tool_calls?.length ||
      !isFinalAnswerReuse(messageText(message))) return message;

  return {
    ...message,
    content: "",
    tool_calls: [
      {
        id: `call_reuse_${Date.now()}`,
        type: "function",
        function: {
          name: "finalAnswer",
          arguments: JSON.stringify({ answer: FINAL_ANSWER_REUSE_TOKEN }),
        },
      },
    ],
  };
}

/**
 * Find the text the "final_answer" sentinel should resolve to, straight from
 * the thread (no mutable agent state, so it survives retries, truncation
 * warnings, resumes and process restarts).
 *
 * Walks back from the end and returns the newest assistant text that isn't
 * itself a sentinel. Text from before later (non-finalAnswer) tool work is
 * only used as a last resort, so we never return the bare sentinel.
 */
export function findReusableAssistantContent(
  messages: Pick<Message, "role" | "content" | "tool_calls">[]
): string | null {
  let fallback: string | null = null;
  let crossedToolWork = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as any;
    if (msg?.role === "tool") {
      // A previous finalAnswer attempt doesn't count as intervening work.
      continue;
    }
    if (msg?.role !== "assistant") continue;
    const onlyFinalAnswerCalls =
      !msg.tool_calls?.length ||
      msg.tool_calls.every((tc: any) => isFinalAnswerTool(tc?.function?.name));
    const text = messageText(msg);
    if (text && !isFinalAnswerReuse(text)) {
      if (!crossedToolWork) return text;
      if (!fallback) fallback = text;
    }
    if (!onlyFinalAnswerCalls) crossedToolWork = true;
  }
  return fallback;
}

function isFinalAnswerTool(name: string | undefined): boolean {
  return !!name && (name === "finalAnswer" || name.endsWith("finalAnswer"));
}

/** True when `toolCall` is finalAnswer called with the reuse sentinel. */
export function isFinalAnswerReuseCall(toolCall: {
  function?: { name?: string; arguments?: any };
}): boolean {
  if (!isFinalAnswerTool(toolCall?.function?.name)) return false;
  const rawArgs = toolCall.function.arguments;
  let args: any = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      args = rawArgs;
    }
  }
  const answer =
    typeof args === "string"
      ? args
      : Array.isArray(args)
      ? args[0]
      : args?.answer;
  return isFinalAnswerReuse(answer);
}

/**
 * If `toolCall` is a finalAnswer call whose answer is the reuse sentinel,
 * return a copy whose answer is `lastAssistantContent`. Otherwise (or when no
 * previous content exists) return the original tool call unchanged.
 */
export function resolveFinalAnswerReuse<
  T extends { function?: { name?: string; arguments?: any } }
>(toolCall: T, lastAssistantContent: string | null | undefined): T {
  if (!lastAssistantContent || !lastAssistantContent.trim()) return toolCall;
  if (!isFinalAnswerTool(toolCall?.function?.name)) return toolCall;

  const rawArgs = toolCall.function.arguments;
  let args: any = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      // Some models send the bare positional string.
      args = rawArgs;
    }
  }

  let answer: unknown;
  if (typeof args === "string") answer = args;
  else if (Array.isArray(args)) answer = args[0];
  else if (args && typeof args === "object") answer = args.answer;

  if (!isFinalAnswerReuse(answer)) return toolCall;

  const nextArgs =
    args && typeof args === "object" && !Array.isArray(args)
      ? { ...args, answer: lastAssistantContent }
      : { answer: lastAssistantContent };

  return {
    ...toolCall,
    function: {
      ...toolCall.function,
      arguments:
        typeof rawArgs === "string" ? JSON.stringify(nextArgs) : nextArgs,
    },
  };
}

const PREVIEW_CHARS = 300;

/** Describe the reuse shortcut for the nag, with a preview of what it would return. */
export function buildFinalAnswerReuseHint(
  lastAssistantContent: string | null | undefined
): string {
  const text = lastAssistantContent?.trim();
  if (!text) return "";
  const preview =
    text.length > PREVIEW_CHARS
      ? `${text.slice(0, PREVIEW_CHARS).trimEnd()}… [+${
          text.length - PREVIEW_CHARS
        } chars]`
      : text;
  return `
        Shortcut: if your previous message already IS the complete final answer,
        do not repeat it. Call finalAnswer with answer "${FINAL_ANSWER_REUSE_TOKEN}"
        and your previous message (${text.length} chars) will be used verbatim:
        <PreviousMessage>${preview}</PreviousMessage>`;
}
