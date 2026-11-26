import { callDaemon, DaemonDownError } from "./client";
import { getSettings } from "./settings";

const DEFAULT_MAX_CHARS = 20_000;

function clip(s: string | undefined, max = DEFAULT_MAX_CHARS) {
  if (s == null) return undefined;
  return s.length > max ? `${s.slice(0, max)}\n…[truncated ${s.length - max} chars; pass maxChars to see more]` : s;
}

function provenance(r: any) {
  return {
    source: r.source, // local | peer | origin
    observer: r.observer,
    observedAt: r.observedAt != null ? new Date(r.observedAt).toISOString() : undefined,
    agreement: r.agreement,
    htmlCid: r.htmlCid,
    textCid: r.textCid,
    extractor: r.extractor,
    private: r.private,
    privateReason: r.privateReason,
  };
}

// ---------------------------------------------------------------- web cache

export interface CandoGetArgs {
  url: string;
  maxAge?: string | number;
  format?: "text" | "html" | "json";
  mode?: "cache-first" | "cache-only" | "origin";
  maxChars?: number;
}

export async function candoGet(args: CandoGetArgs) {
  if (!args?.url) throw new Error("candoGet: url is required");
  const format = args.format || "text";
  const r = await callDaemon("web", "/v1/web", {
    query: { url: args.url, maxAge: args.maxAge, mode: args.mode, format: "json" },
  });
  const out: any = { url: r.url, finalUrl: r.finalUrl, title: r.title, status: r.status, contentType: r.contentType, provenance: provenance(r) };
  if (format === "html") out.html = clip(r.html, args.maxChars);
  else if (format === "json") { out.text = clip(r.text, args.maxChars); out.html = clip(r.html, args.maxChars); out.lang = r.lang; }
  else out.text = clip(r.text, args.maxChars);
  return out;
}

export async function candoHistory(args: { url: string }) {
  if (!args?.url) throw new Error("candoHistory: url is required");
  const h = await callDaemon("web", "/v1/web/history", { query: { url: args.url } });
  return {
    url: h.url,
    count: h.entries?.length ?? 0,
    entries: (h.entries || []).map((e: any) => ({ ...e, observedAt: new Date(e.observedAt).toISOString() })),
  };
}

// ------------------------------------------------------------------- search

export interface CandoSearchArgs {
  query?: string;
  queryJson?: string | Record<string, unknown>;
  limit?: number;
  domain?: string;
  schema?: string;
}

export function buildSearchBody(args: CandoSearchArgs) {
  let body: any;
  if (args.queryJson != null && args.queryJson !== "") {
    body = typeof args.queryJson === "string" ? JSON.parse(args.queryJson) : { ...args.queryJson };
  } else if (args.query) {
    body = { semantic: { query: args.query }, text: args.query };
  } else {
    throw new Error("candoSearch: pass `query` (text) or `queryJson` (CanDo query object)");
  }
  if (args.limit != null) body.limit = args.limit;
  if (args.domain) body.where = { ...(body.where || {}), domain: args.domain };
  if (args.schema) body.target = { ...(body.target || {}), schema: args.schema };
  if (body.limit == null) body.limit = 10;
  return body;
}

export async function candoSearch(args: CandoSearchArgs) {
  const r = await callDaemon("search", "/v1/search", { body: buildSearchBody(args) });
  return {
    results: (r.results || []).map((x: any) => ({
      ...x,
      observedAt: typeof x.observedAt === "number" ? new Date(x.observedAt).toISOString() : x.observedAt,
    })),
    asked: r.asked,
    answered: r.answered,
    tookMs: r.tookMs,
  };
}

export interface CandoPublishArgs {
  url?: string;
  text?: string;
  title?: string;
}

export async function candoPublish(args: CandoPublishArgs) {
  if (!args?.url && !args?.text) throw new Error("candoPublish: pass `url`, or `text` (+ `title`, optional `url`)");
  if (args.text) {
    const r = await callDaemon("search", "/v1/index", { body: { text: args.text, title: args.title, url: args.url } });
    return { published: true, via: "search", result: r };
  }
  try {
    const r = await callDaemon("search", "/v1/index", { body: { url: args.url } });
    return { published: true, via: "search", result: r };
  } catch (e) {
    if (!(e instanceof DaemonDownError)) throw e;
    // search daemon is down: at least capture through the web cache (shared per its --share policy).
    const r = await callDaemon("web", "/v1/web", { query: { url: args.url, format: "json" } });
    return {
      published: false,
      via: "web-cache",
      note: "search daemon not running, page was only captured by the web cache (sharing follows its --share policy and is not indexed). Start search with: knowhow cando start --apps search",
      provenance: provenance(r),
    };
  }
}

// ------------------------------------------------------------------- status

export async function candoStatus() {
  const s = getSettings();
  const probe = async (app: "web" | "search" | "poe") => {
    const base: any = { url: s.urls[app] };
    try {
      base.stats = await callDaemon(app, "/v1/stats", { timeoutMs: 4000, noAutoStart: true });
      base.up = true;
    } catch (e: any) {
      base.up = false;
      base.error = e instanceof DaemonDownError ? "not running" : e.message;
      base.start = `knowhow cando start --apps ${app}`;
      return base;
    }
    try {
      base.info = await callDaemon(app, "/v1/info", { timeoutMs: 4000, noAutoStart: true });
      base.peerId = base.info?.peerId;
    } catch {
      /* poe-trade has no /v1/info */
    }
    return base;
  };
  const [web, search, poe] = await Promise.all([probe("web"), probe("search"), probe("poe")]);
  return { web, search, poe, repoDir: s.repoDir, autoStart: s.autoStart };
}
