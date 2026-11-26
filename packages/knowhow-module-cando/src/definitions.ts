import type { Tool } from "@tyvm/knowhow";

const fn = (name: string, description: string, properties: Record<string, any>, required: string[] = []): Tool => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", positional: false, properties, required },
  },
} as any);

const specProps = {
  query: { type: "object", description: "Advanced: canonical PoE TradeQuery {realm, league, status, type?, options, ranges, stats:[{id,min?,max?}], sort}." },
  search: { type: "object", description: "Advanced: a poe2stash Poe2ItemSearch {baseType, rarity, explicit:[{id,min,max}], ...}; pair with league." },
  base: { type: "string", description: "Simple form: item base type, e.g. 'Sapphire Ring'." },
  rarity: { type: "string", description: "Simple form: normal|magic|rare|unique." },
  stats: { type: "array", items: { type: "object" }, description: "Simple form: [{id:'explicit.stat_...', min?, max?}]." },
  league: { type: "string", description: "League (default Standard)." },
  realm: { type: "string", description: "poe2 (default) | pc | xbox | sony." },
};

export const genericDefinitions: Tool[] = [
  fn(
    "candoGet",
    "Fetch a web page through the CanDo peer-to-peer cache (local store -> peers -> origin). Returns readable text by default plus provenance " +
      "(source local|peer|origin, observer peer id, observedAt, agreement = how many observers saw the same HTML, CIDs). " +
      "Prefer this over a plain fetch for public pages: it saves origin load and shows how fresh and how corroborated the content is. Only public, unauthenticated pages are fetched.",
    {
      url: { type: "string", description: "Page URL." },
      maxAge: { type: "string", description: "Accept cached copies up to this old: '30m', '1h', '2d' or ms. Older triggers a recapture." },
      format: { type: "string", enum: ["text", "html", "json"], description: "text (default, readability extract) | html | json (both)." },
      mode: { type: "string", enum: ["cache-first", "cache-only", "origin"], description: "cache-only never touches the origin (404 on miss); origin forces a fresh capture." },
      maxChars: { type: "number", description: "Truncate text/html to this many characters (default 20000)." },
    },
    ["url"]
  ),
  fn(
    "candoHistory",
    "List every known capture (time, observer, HTML CID, status) of a URL in the CanDo cache, newest first. Use to see how a page changed or who observed it.",
    { url: { type: "string", description: "Page URL." } },
    ["url"]
  ),
  fn(
    "candoSearch",
    "Semantic + keyword search across the CanDo network (local index plus peer indexers). Results carry provenance: observer, observedAt, CIDs, score and which peers answered. " +
      "Pass plain `query`, or a full CanDo query object as `queryJson` for structured searches.",
    {
      query: { type: "string", description: "Natural-language / keyword query." },
      queryJson: { type: "string", description: "Advanced: JSON string of a CanDo query {target?, semantic?, text?, where?, limit?}. Overrides `query`." },
      limit: { type: "number", description: "Max results (default 10)." },
      domain: { type: "string", description: "Only results from this domain." },
      schema: { type: "string", description: "Only results of this schema (e.g. web.page.text)." },
    }
  ),
  fn(
    "candoPublish",
    "Capture and index content in your local CanDo node so peers can find it. ONLY publish public, unauthenticated content: the daemon refuses private pages (logged-in, cookies, no-store, private hosts) and follows its sharing policy " +
      "(sharing to peers is opt-in via `--share`). Pass a `url` to capture it, or `text` (+ `title`, optional `url`) to index a document you wrote.",
    {
      url: { type: "string", description: "Public URL to capture and index." },
      text: { type: "string", description: "Document text to index (instead of fetching a URL)." },
      title: { type: "string", description: "Title for `text`." },
    }
  ),
  fn(
    "candoStatus",
    "Report which local CanDo daemons (web-cache :4747, search :4750, poe-trade :8790) are up, with peer ids and stats. Not-running daemons include the exact `knowhow cando start` command.",
    {}
  ),
];

export const poeDefinitions: Tool[] = [
  fn(
    "candoPoePriceCheck",
    "Price-check a Path of Exile item/query through the CanDo network: answers from cached searches (own store, peers, range-subsumption) and only hits the GGG origin for what is missing. " +
      "Returns an estimate, cheapest listings, which sources answered, origin call counts, and the best bid / demand levels when the node has a buy-order book.",
    { ...specProps, mode: { type: "string", enum: ["auto", "cache-only", "origin"] }, maxAgeMs: { type: "number" }, topN: { type: "number" }, maxListings: { type: "number", description: "Listings to return (default 10)." } }
  ),
  fn(
    "candoPoeBid",
    "Place a PoE buy order (limit-order bid): 'I would buy an item matching this spec for up to maxPrice'. Shared on the CanDo order book; sellers and listings matching it notify you. Settlement is in-game via the contact field. Expires within 7 days.",
    {
      ...specProps,
      maxPrice: { type: "object", description: "{amount:number, currency:'divine'|'exalted'|...}", properties: { amount: { type: "number" }, currency: { type: "string" } } },
      quantity: { type: "number", description: "How many (default 1)." },
      expiresAt: { type: "string", description: "ISO time (max 7 days ahead). Default: expiresInHours from now." },
      expiresInHours: { type: "number", description: "Default 24." },
      contact: { type: "object", description: "{account?, character?, note?}: how a seller can reach you in game." },
    },
    ["maxPrice"]
  ),
  fn("candoPoeBidCancel", "Cancel one of your PoE buy orders by id.", { id: { type: "string", description: "Order id (CID) from candoPoeBid / candoPoeBids." } }, ["id"]),
  fn(
    "candoPoeBids",
    "List PoE buy orders on this node's order book (mine by default).",
    { realm: { type: "string" }, league: { type: "string" }, mine: { type: "boolean", description: "Only my orders (default true); false lists the whole book." } }
  ),
  fn(
    "candoPoeBidMatch",
    "Would anyone buy this? Match an item (pass `item` or `listing` JSON) or a spec against the order book; returns matching bids, best price first.",
    { ...specProps, item: { type: "object", description: "PoE item JSON." }, listing: { type: "object", description: "A listing object." } }
  ),
  fn("candoPoeBidMatches", "List match notifications for my buy orders ('an item matching your bid was listed'); `fillable` means the price is within your maxPrice.", {}),
];
