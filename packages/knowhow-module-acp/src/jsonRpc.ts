/**
 * Minimal JSON-RPC 2.0 peer over newline-delimited JSON streams, as used by
 * the Agent Client Protocol (ACP, https://agentclientprotocol.com) on stdio.
 *
 * Both sides of ACP are peers: the client calls `initialize`, `session/new`,
 * `session/prompt`... on the agent, and the agent calls
 * `session/request_permission`, `fs/read_text_file`... on the client and sends
 * `session/update` notifications. One `JsonRpcPeer` handles both directions.
 *
 * We implement this directly instead of depending on `@agentclientprotocol/sdk`
 * because that package is ESM-only and this package builds to CommonJS.
 */
import { EventEmitter } from "events";
import type { Readable, Writable } from "stream";

export type JsonRpcId = number | string;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

export class JsonRpcError extends Error {
  constructor(public code: number, message: string, public data?: any) {
    super(message);
  }
}

export const JSONRPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** ACP: authentication required */
  authRequired: -32000,
};

export type RequestHandler = (params: any, method: string) => any | Promise<any>;
export type NotificationHandler = (params: any, method: string) => void | Promise<void>;

export interface JsonRpcPeerOptions {
  /** Called for malformed lines / handler errors on notifications. */
  onError?: (err: Error) => void;
  /** Called for every raw message in/out (debugging). */
  trace?: (dir: "in" | "out", msg: JsonRpcMessage) => void;
}

export class JsonRpcPeer extends EventEmitter {
  private nextId = 1;
  private pending = new Map<
    JsonRpcId,
    { resolve: (v: any) => void; reject: (e: Error) => void; method: string }
  >();
  private requestHandlers = new Map<string, RequestHandler>();
  private notificationHandlers = new Map<string, NotificationHandler>();
  private fallbackRequest?: RequestHandler;
  private buf = "";
  private closed = false;

  constructor(
    private input: Readable,
    private output: Writable | { write: (chunk: string) => any },
    private opts: JsonRpcPeerOptions = {}
  ) {
    super();
    if ((input as any).setEncoding) (input as any).setEncoding("utf8");
    input.on("data", (chunk: any) => this.onData(String(chunk)));
    input.on("end", () => this.close(new Error("JSON-RPC input ended")));
    input.on("close", () => this.close(new Error("JSON-RPC input closed")));
  }

  /** Register a handler for incoming requests (`id` present). */
  onRequest(method: string, handler: RequestHandler) {
    this.requestHandlers.set(method, handler);
    return this;
  }

  /** Handler for requests with no specific handler (else -32601). */
  onAnyRequest(handler: RequestHandler) {
    this.fallbackRequest = handler;
    return this;
  }

  /** Register a handler for incoming notifications (no `id`). */
  onNotification(method: string, handler: NotificationHandler) {
    this.notificationHandlers.set(method, handler);
    return this;
  }

  request<T = any>(method: string, params?: any): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`JSON-RPC peer closed (calling ${method})`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: any) {
    if (this.closed) return;
    this.send({ jsonrpc: "2.0", method, params });
  }

  get isClosed() {
    return this.closed;
  }

  /** Reject all in-flight requests and stop. Idempotent. */
  close(reason: Error = new Error("JSON-RPC peer closed")) {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) p.reject(reason);
    this.pending.clear();
    this.emit("close", reason);
  }

  private send(msg: JsonRpcMessage) {
    this.opts.trace?.("out", msg);
    try {
      this.output.write(JSON.stringify(msg) + "\n");
    } catch (e: any) {
      this.opts.onError?.(e);
    }
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string) {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      // Agents sometimes print non-protocol noise to stdout; ignore it.
      this.opts.onError?.(new Error(`Ignoring non-JSON line: ${line.slice(0, 200)}`));
      return;
    }
    this.opts.trace?.("in", msg);
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      void this.handleRequest(msg);
    } else if (msg.method) {
      void this.handleNotification(msg);
    } else if (msg.id !== undefined && msg.id !== null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new JsonRpcError(msg.error.code, `${p.method}: ${msg.error.message}`, msg.error.data);
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private async handleRequest(msg: JsonRpcMessage) {
    const handler = this.requestHandlers.get(msg.method!) ?? this.fallbackRequest;
    if (!handler) {
      this.send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: JSONRPC_ERRORS.methodNotFound, message: `Method not found: ${msg.method}` },
      });
      return;
    }
    try {
      const result = await handler(msg.params, msg.method!);
      this.send({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
    } catch (e: any) {
      const code = e instanceof JsonRpcError ? e.code : JSONRPC_ERRORS.internal;
      this.send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code, message: e?.message || String(e), data: e?.data },
      });
    }
  }

  private async handleNotification(msg: JsonRpcMessage) {
    const handler = this.notificationHandlers.get(msg.method!);
    if (!handler) return;
    try {
      await handler(msg.params, msg.method!);
    } catch (e: any) {
      this.opts.onError?.(e);
    }
  }
}

/** ACP protocol version this implementation speaks. */
export const ACP_PROTOCOL_VERSION = 1;
