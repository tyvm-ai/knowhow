import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startFake } from "./fake.mjs";

const require = createRequire(import.meta.url);
const m = require("../ts_build/index.js");

let fake;
test.before(async () => {
  fake = await startFake();
  process.env.CANDO_WEB_URL = fake.url;
  process.env.CANDO_SEARCH_URL = fake.url;
  process.env.CANDO_POE_URL = fake.url;
  delete process.env.CANDO_AUTOSTART;
});
test.after(() => fake.close());
const last = () => fake.calls[fake.calls.length - 1];

test("module shape: generic + poe tools, cando prefix, CLI registration guarded", async () => {
  const mod = m.default;
  const names = mod.tools.map((t) => t.name);
  for (const n of ["candoGet", "candoHistory", "candoSearch", "candoPublish", "candoStatus", "candoPoePriceCheck", "candoPoeBid", "candoPoeBids", "candoPoeBidMatch", "candoPoeBidMatches", "candoPoeBidCancel"]) assert.ok(names.includes(n), n);
  for (const t of mod.tools) { assert.equal(t.definition.function.name, t.name); assert.equal(typeof t.handler, "function"); assert.ok(t.name.startsWith("cando")); }
  assert.equal(m.genericTools.length, 5);
  await mod.register({ config: {}, cwd: "." }); // no Program: must not throw
  const { Command } = require("commander");
  const program = new Command();
  await mod.register({ config: {}, cwd: ".", context: { Program: program } });
  await mod.register({ config: {}, cwd: ".", context: { Program: program } }); // idempotent
  assert.equal(program.commands.filter((c) => c.name() === "cando").length, 1);
  const sub = program.commands.find((c) => c.name() === "cando").commands.map((c) => c.name());
  for (const s of ["start", "status", "stop", "logs", "get", "search"]) assert.ok(sub.includes(s), s);
});

test("candoGet returns text + provenance, passes params", async () => {
  const r = await m.candoGet({ url: "http://a/", maxAge: "1h", mode: "cache-only" });
  assert.equal(r.provenance.source, "peer");
  assert.equal(r.provenance.observer, "12D3peer");
  assert.equal(r.provenance.agreement, 2);
  assert.equal(r.provenance.observedAt, "2023-11-14T22:13:20.000Z");
  assert.equal(r.text.length, 50);
  assert.equal(r.html, undefined);
  assert.deepEqual([last().query.maxAge, last().query.mode, last().query.format], ["1h", "cache-only", "json"]);
  const h = await m.candoGet({ url: "http://a/", format: "html" });
  assert.equal(h.html, "<p>hi</p>");
  const t = await m.candoGet({ url: "http://a/", maxChars: 10 });
  assert.match(t.text, /truncated 40 chars/);
});

test("candoGet surfaces daemon HTTP errors", async () => {
  await assert.rejects(m.candoGet({ url: "http://missing/" }), /404.*not cached/);
});

test("candoHistory", async () => {
  const r = await m.candoHistory({ url: "http://a/" });
  assert.equal(r.count, 1);
  assert.equal(r.entries[0].htmlCid, "c");
});

test("candoSearch builds the query body", async () => {
  const r = await m.candoSearch({ query: "hello", limit: 5, domain: "a.com", schema: "web.page.text" });
  assert.deepEqual(last().body, { semantic: { query: "hello" }, text: "hello", limit: 5, where: { domain: "a.com" }, target: { schema: "web.page.text" } });
  assert.equal(r.results[0].observedAt, "2023-11-14T22:13:20.000Z");
  assert.deepEqual(r.answered, ["p"]);
  await m.candoSearch({ queryJson: '{"text":"x","where":{"observer":"o"}}', domain: "d" });
  assert.deepEqual(last().body, { text: "x", where: { observer: "o", domain: "d" }, limit: 10 });
  await assert.rejects(m.candoSearch({}), /pass `query`/);
});

test("candoPublish: text and url go to /v1/index", async () => {
  await m.candoPublish({ text: "doc", title: "T" });
  assert.deepEqual(last().body, { text: "doc", title: "T" });
  const r = await m.candoPublish({ url: "http://a/" });
  assert.equal(r.published, true);
  assert.deepEqual(last().body, { url: "http://a/" });
  await assert.rejects(m.candoPublish({}), /pass `url`/);
});

test("candoStatus reports up daemons with peer id", async () => {
  const s = await m.candoStatus();
  assert.equal(s.web.up, true);
  assert.equal(s.search.peerId, "12D3fake");
});

test("poe price check, bids, match, cancel", async () => {
  const pc = await m.candoPoePriceCheck({ base: "Sapphire Ring", rarity: "rare", stats: [{ id: "explicit.stat_1", min: 90 }], maxListings: 3 });
  assert.equal(pc.listings.length, 3);
  assert.equal(pc.listingCount, 20);
  assert.equal(pc.bids.count, 1);
  assert.equal(last().body.query.type, "Sapphire Ring");
  assert.equal(last().body.query.options["type_filters.rarity"], "rare");
  const bid = await m.candoPoeBid({ base: "Ring", maxPrice: { amount: 3, currency: "divine" }, contact: { character: "Me" } });
  assert.equal(bid.id, "bafybid");
  assert.equal(last().body.quantity, 1);
  assert.ok(last().body.expiresAt > Date.now());
  assert.equal(last().body.maxPrice.amount, 3);
  await assert.rejects(m.candoPoeBid({ base: "Ring" }), /maxPrice/);
  await m.candoPoeBids();
  assert.equal(last().query.mine, "1");
  const mt = await m.candoPoeBidMatch({ item: { name: "x" } });
  assert.deepEqual(last().body, { item: { name: "x" } });
  assert.equal(mt.matches.length, 1);
  await m.candoPoeBidMatches();
  assert.equal(last().path, "/v1/poe/bids/matches");
  const c = await m.candoPoeBidCancel({ id: "bafybid" });
  assert.equal(c.cancelled, "bafybid");
  assert.equal(last().method, "DELETE");
  assert.throws(() => m.buildPoeSpec({}), /pass `query`/);
});

test("not-running error names the start command (all three apps)", async () => {
  process.env.CANDO_WEB_URL = "http://127.0.0.1:1";
  process.env.CANDO_SEARCH_URL = "http://127.0.0.1:1";
  process.env.CANDO_POE_URL = "http://127.0.0.1:1";
  try {
    await assert.rejects(m.candoGet({ url: "http://a/" }), (e) => e instanceof m.DaemonDownError && /knowhow cando start --apps web/.test(e.message));
    await assert.rejects(m.candoSearch({ query: "q" }), /knowhow cando start --apps search/);
    await assert.rejects(m.candoPoePriceCheck({ base: "x" }), /knowhow cando start --apps poe/);
    const s = await m.candoStatus();
    assert.equal(s.web.up, false);
    assert.equal(s.web.start, "knowhow cando start --apps web");
  } finally {
    process.env.CANDO_WEB_URL = process.env.CANDO_SEARCH_URL = process.env.CANDO_POE_URL = fake.url;
  }
});

test("poeTools:false config drops the PoE group at init()", async () => {
  const before = m.default.tools.length;
  await m.default.init({ config: { cando: { poeTools: false } }, cwd: "." });
  assert.equal(m.default.tools.length, before - 6);
  assert.ok(!m.default.tools.some((t) => t.name.startsWith("candoPoe")));
});
