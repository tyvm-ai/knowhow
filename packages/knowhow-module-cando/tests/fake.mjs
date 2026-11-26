import http from "node:http";

/** One tiny server that plays web-cache, search and poe-trade. Records requests. */
export async function startFake() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    const u = new URL(req.url, "http://x");
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body });
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const p = u.pathname;
    if (p === "/v1/web") {
      if (u.searchParams.get("url") === "http://missing/") return send(404, { error: "not cached" });
      return send(200, { url: u.searchParams.get("url"), status: 200, contentType: "text/html", html: "<p>hi</p>", text: "x".repeat(50), title: "T", extractor: "extract.readability@1", observedAt: 1700000000000, observer: "12D3peer", agreement: 2, source: "peer", htmlCid: "bafyhtml", textCid: "bafytext", private: false });
    }
    if (p === "/v1/web/history") return send(200, { url: u.searchParams.get("url"), entries: [{ observedAt: 1700000000000, observer: "o", htmlCid: "c", status: 200, private: false }] });
    if (p === "/v1/stats") return send(200, { localHits: 1 });
    if (p === "/v1/info") return send(200, { peerId: "12D3fake" });
    if (p === "/v1/search") return send(200, { results: [{ logicalId: "l1", url: "http://a/", title: "A", snippet: "s", score: 0.9, schema: "web.page.text", observer: "o", observedAt: 1700000000000, cids: { text: "t" }, providers: ["p"] }], asked: ["p"], answered: ["p"], tookMs: 3 });
    if (p === "/v1/index") return send(200, { indexed: true, logicalId: "l2" });
    if (p === "/v1/poe/price-check") return send(200, { label: "full", estimate: { price: { amount: 3, currency: "divine" } }, listings: Array.from({ length: 20 }, (_, i) => ({ id: String(i) })), fromCache: 20, originCalls: { search: 0, fetch: 0 }, sources: [{ observer: "o", observedAt: 1700000000000, kind: "exact", listings: 20 }], bids: { best: { amount: 2, currency: "divine" }, count: 1 } });
    if (p === "/v1/poe/bids" && req.method === "POST") return send(200, { id: "bafybid" });
    if (p === "/v1/poe/bids" && req.method === "GET") return send(200, { bids: [{ id: "bafybid" }] });
    if (p.startsWith("/v1/poe/bids/match") ) return send(200, req.method === "POST" ? { matches: [{ id: "bafybid" }] } : { matches: [] });
    if (p.startsWith("/v1/poe/bids/") && req.method === "DELETE") return send(200, { cancelled: p.split("/").pop() });
    send(404, { error: "no route " + p });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, calls, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
