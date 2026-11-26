import { callDaemon } from "./client";

export interface PoeItemSpecArgs {
  /** Full canonical TradeQuery (advanced) or {search: Poe2ItemSearch}; wins over the flat fields. */
  query?: Record<string, unknown>;
  search?: Record<string, unknown>;
  /** Flat convenience fields. */
  base?: string;
  rarity?: string;
  stats?: Array<{ id: string; min?: number; max?: number }>;
  league?: string;
  realm?: string;
}

/** Build the request body shared by price-check / search / bids from flexible args. */
export function buildPoeSpec(a: PoeItemSpecArgs): Record<string, unknown> {
  if (a.query && typeof a.query === "object") return { query: a.query };
  if (a.search && typeof a.search === "object") {
    return { search: a.search, ...(a.league ? { league: a.league } : {}), ...(a.realm ? { realm: a.realm } : {}) };
  }
  if (!a.base && !(a.stats && a.stats.length)) {
    throw new Error("pass `query` (TradeQuery), `search` (Poe2ItemSearch), or `base` (+ optional `rarity`, `stats`)");
  }
  return {
    query: {
      realm: a.realm || "poe2",
      league: a.league || "Standard",
      status: "any",
      ...(a.base ? { type: a.base } : {}),
      options: a.rarity ? { "type_filters.rarity": a.rarity } : {},
      ranges: {},
      stats: a.stats || [],
      sort: { key: "price", dir: "asc" },
    },
  };
}

export interface PoePriceCheckArgs extends PoeItemSpecArgs {
  mode?: "auto" | "cache-only" | "origin";
  maxAgeMs?: number;
  topN?: number;
  maxListings?: number;
}

export async function candoPoePriceCheck(a: PoePriceCheckArgs) {
  const body = { ...buildPoeSpec(a), maxAgeMs: a.maxAgeMs, topN: a.topN, mode: a.mode };
  const r = await callDaemon("poe", "/v1/poe/price-check", { body, timeoutMs: 120_000 });
  const max = a.maxListings ?? 10;
  return {
    label: r.label,
    reason: r.reason,
    estimate: r.estimate,
    bids: r.bids,
    listingCount: r.listings?.length ?? 0,
    listings: (r.listings || []).slice(0, max),
    fromCache: r.fromCache,
    originCalls: r.originCalls,
    sources: (r.sources || []).map((s: any) => ({
      ...s,
      observedAt: typeof s.observedAt === "number" ? new Date(s.observedAt).toISOString() : s.observedAt,
    })),
  };
}

export interface PoeBidArgs extends PoeItemSpecArgs {
  maxPrice: { amount: number; currency: string };
  quantity?: number;
  /** ISO time or epoch ms. Max 7 days ahead. */
  expiresAt?: string | number;
  expiresInHours?: number;
  contact?: { account?: string; character?: string; note?: string };
}

export async function candoPoeBid(a: PoeBidArgs) {
  if (!a?.maxPrice || typeof a.maxPrice.amount !== "number" || !a.maxPrice.currency) {
    throw new Error("candoPoeBid: maxPrice {amount, currency} is required");
  }
  let expiresAt: number | undefined;
  if (a.expiresAt != null) expiresAt = typeof a.expiresAt === "number" ? a.expiresAt : Date.parse(a.expiresAt);
  else expiresAt = Date.now() + (a.expiresInHours ?? 24) * 3_600_000;
  if (expiresAt == null || Number.isNaN(expiresAt)) throw new Error("candoPoeBid: bad expiresAt");
  const body = {
    ...buildPoeSpec(a),
    maxPrice: a.maxPrice,
    quantity: a.quantity ?? 1,
    expiresAt,
    ...(a.contact ? { contact: a.contact } : {}),
  };
  return callDaemon("poe", "/v1/poe/bids", { body });
}

export async function candoPoeBidCancel(a: { id: string }) {
  if (!a?.id) throw new Error("candoPoeBidCancel: id is required");
  return callDaemon("poe", `/v1/poe/bids/${encodeURIComponent(a.id)}`, { method: "DELETE" });
}

export async function candoPoeBids(a: { realm?: string; league?: string; mine?: boolean } = {}) {
  return callDaemon("poe", "/v1/poe/bids", {
    query: { realm: a.realm, league: a.league, mine: a.mine === false ? undefined : "1" },
  });
}

/** "Would anyone buy this?": pass an item/listing (as `item`) or a spec. */
export async function candoPoeBidMatch(a: PoeItemSpecArgs & { item?: Record<string, unknown>; listing?: Record<string, unknown> }) {
  const body = a.item ? { item: a.item } : a.listing ? { listing: a.listing } : buildPoeSpec(a);
  return callDaemon("poe", "/v1/poe/bids/match", { body });
}

export async function candoPoeBidMatches() {
  return callDaemon("poe", "/v1/poe/bids/matches");
}
