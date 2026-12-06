/**
 * Worker-side guard for incoming MCP messages (message-chain hardening).
 *
 * Applied to every raw websocket message BEFORE the MCP server sees it:
 *  - `tools/call` for a tool that is not in the worker's *current* allowed list is rejected (call-time allowlist,
 *    independent of what the MCP server happens to have registered, e.g. after a reload or a reconnect).
 *  - JSON-RPC request ids must be unique per connection: a repeated id is a replay (or a confused sender).
 *  - `tools/call` must be a request (carry an id); notifications cannot trigger tools.
 *  - an audit line is written for every tool call: name + argument KEYS only (never values: they may hold secrets).
 */

/** Plain shape (not a discriminated union: this package does not compile with strictNullChecks). */
export interface GuardVerdict {
  ok: boolean;
  id?: string | number | null;
  code?: number;
  message?: string;
}

export type CallGuardOptions = {
  /** Names of the tools currently exposed (evaluated per call). */
  allowedTools: () => Iterable<string>;
  audit?: (line: string) => void;
  /** Max remembered ids per connection before the oldest are forgotten (bounded memory). */
  maxIds?: number;
};

const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;

export class CallGuard {
  private seen = new Set<string>();
  private order: string[] = [];
  private readonly maxIds: number;

  constructor(private opts: CallGuardOptions) {
    this.maxIds = opts.maxIds ?? 10_000;
  }

  /** Forget replay state (call when a new websocket connection starts). */
  reset() {
    this.seen.clear();
    this.order = [];
  }

  private remember(key: string) {
    this.seen.add(key);
    this.order.push(key);
    while (this.order.length > this.maxIds) {
      const old = this.order.shift();
      if (old !== undefined) this.seen.delete(old);
    }
  }

  inspect(message: unknown): GuardVerdict {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return { ok: false, id: null, code: ERR_INVALID_REQUEST, message: "JSON-RPC batches/non-objects are not accepted" };
    }
    const m = message as { id?: unknown; method?: unknown; params?: any };
    const hasId = m.id !== undefined && m.id !== null;
    const idOk = typeof m.id === "string" || typeof m.id === "number";
    const id = idOk ? (m.id as string | number) : null;

    if (typeof m.method !== "string") return { ok: true }; // responses etc: nothing to gate

    if (hasId && !idOk) {
      return { ok: false, id: null, code: ERR_INVALID_REQUEST, message: "request id must be a string or number" };
    }

    if (hasId) {
      const key = `${typeof m.id}:${String(m.id)}`;
      if (this.seen.has(key)) {
        return { ok: false, id, code: ERR_INVALID_REQUEST, message: `duplicate request id ${JSON.stringify(m.id)} (replay rejected)` };
      }
      this.remember(key);
    }

    if (m.method === "tools/call") {
      const name = m.params?.name;
      if (!hasId) {
        return { ok: false, id: null, code: ERR_INVALID_REQUEST, message: "tools/call must be a request with an id" };
      }
      if (typeof name !== "string") {
        return { ok: false, id, code: ERR_INVALID_REQUEST, message: "tools/call requires a tool name" };
      }
      const argKeys =
        m.params?.arguments && typeof m.params.arguments === "object"
          ? Object.keys(m.params.arguments).slice(0, 20).join(",")
          : "";
      const allowed = new Set(this.opts.allowedTools());
      const permitted = allowed.has(name);
      this.opts.audit?.(
        `tool-call ${permitted ? "ALLOW" : "DENY"} name=${JSON.stringify(name.slice(0, 120))} args=[${argKeys}] id=${JSON.stringify(m.id)}`
      );
      if (!permitted) {
        return { ok: false, id, code: ERR_METHOD_NOT_FOUND, message: `tool not allowed on this worker: ${name.slice(0, 120)}` };
      }
    }
    return { ok: true };
  }

  /** JSON-RPC error response for a rejected message. */
  static errorResponse(v: GuardVerdict) {
    return { jsonrpc: "2.0", id: v.id ?? null, error: { code: v.code ?? -32600, message: v.message ?? "rejected" } };
  }
}
