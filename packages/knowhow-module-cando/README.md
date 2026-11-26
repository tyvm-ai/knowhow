# @tyvm/knowhow-module-cando

Knowhow CLI module for the **CanDo** peer-to-peer network (`~/dev/cyg`). It is a *thin HTTP client* over the CanDo
apps' local daemons, plus a small process manager that can start them. Knowhow stays CommonJS and contains no libp2p:
the daemons own the peer connections, stores and DHT state.

| daemon | default URL | what |
|---|---|---|
| web-cache (`apps/web-cache`) | `http://127.0.0.1:4747` | p2p HTTP cache: `GET /v1/web`, `/v1/web/history`, `/v1/stats`, `/v1/info` |
| search (`apps/search`) | `http://127.0.0.1:4750` | hybrid semantic+keyword index: `POST /v1/search`, `POST /v1/index` |
| poe-trade (`apps/poe-trade`) | `http://127.0.0.1:8790` | price check + buy orders: `POST /v1/poe/price-check`, `/v1/poe/bids*` |

Maps to CanDo roadmap Phase 2d (Knowhow tools `cando_get`, `cando_publish`, `cando_derivations`, `cando_search`, `knowhow cando start`).
`cando_derivations` is not exposed yet (no daemon endpoint).

## Install / enable

```bash
cd ~/dev/knowhow/packages/knowhow-module-cando && npm run compile      # ts_build/
cd ~/dev/cyg && npm install && npm run build                           # the daemons
```
In `.knowhow/knowhow.json` (local or `~/.knowhow/knowhow.json`):
```json
{
  "modules": ["./packages/knowhow-module-cando"],
  "cando": { "autoStart": false }
}
```
or `"modules": ["@tyvm/knowhow-module-cando"]` once published. Tools are all prefixed `cando`: `enableTools("cando*")`
(generic only: `candoGet`, `candoHistory`, `candoSearch`, `candoPublish`, `candoStatus`; PoE only: `candoPoe*`).
Set `cando.poeTools: false` to not register the PoE group at all.

## Config (`config.cando`, all optional; env wins)

| key | env | default |
|---|---|---|
| `webCacheUrl` | `CANDO_WEB_URL` | `http://127.0.0.1:4747` |
| `searchUrl` | `CANDO_SEARCH_URL` | `http://127.0.0.1:4750` |
| `poeUrl` | `CANDO_POE_URL` | `http://127.0.0.1:8790` |
| `repoDir` | `CANDO_REPO` | `~/dev/cyg` |
| `dataDir` | `CANDO_DATA_DIR` | `~/.knowhow/cando` (pid files `run/`, logs `logs/`, daemon data `data/<app>`) |
| `autoStart` | `CANDO_AUTOSTART=1` | `false`: when a tool finds its daemon down, start it (default flags) and retry once |
| `poeTools` | | `true` |
| `startArgs` | | `{"web": ["--deny-list", "/path"]}` extra args appended on start |
| `timeoutMs` | | `60000` |

The start command derives each daemon's `--api-port` from its configured URL.

## Tools

| tool | does |
|---|---|
| `candoGet {url, maxAge?, format?: text\|html\|json, mode?, maxChars?}` | page via the cache (local -> peers -> origin); text by default; returns `provenance {source local\|peer\|origin, observer, observedAt, agreement, htmlCid, textCid, ...}` |
| `candoHistory {url}` | every known capture of the URL |
| `candoSearch {query \| queryJson, limit?, domain?, schema?}` | search; results have `observer, observedAt, cids, score, providers`, plus `asked/answered` peers |
| `candoPublish {url \| text,title,url?}` | capture + index (public, unauthenticated content only; the daemon enforces the sharing policy). If search is down a URL is only captured by the web cache and the result says so |
| `candoStatus {}` | which daemons are up, peer ids, stats, and the exact start command for each that is down |
| `candoPoePriceCheck {base,rarity,stats \| query \| search, league?, mode?, maxListings?}` | price check via cached searches + shape subsumption; includes `bids` summary when the node has the order book |
| `candoPoeBid {..spec, maxPrice:{amount,currency}, quantity?, expiresInHours?\|expiresAt?, contact?}` | place a buy order |
| `candoPoeBidCancel {id}`, `candoPoeBids {mine?,realm?,league?}`, `candoPoeBidMatch {item\|listing\|spec}`, `candoPoeBidMatches {}` | cancel / list / "would anyone buy this" / match notifications |

A daemon that is not running gives: `CanDo web-cache daemon is not reachable at ... Start it with: knowhow cando start --apps web`.

## CLI

```bash
knowhow cando start [--apps web,search,poe|all] [--bootstrap <multiaddr,..>] [--data-dir D] [--share] [--allow-private] [--origin URL | --live] [--extra 'web=--deny-list x.txt']
knowhow cando status [--json]      # up/down, pid, peer id, stats
knowhow cando stop [--apps ...]    # SIGTERM (SIGKILL after 8 s)
knowhow cando logs [web|search|poe] [-n 50]
knowhow cando get <url> [--format text|html|json] [--max-age 1h] [--mode cache-only|origin] [--json]
knowhow cando search <query...> [--limit 10] [--domain d] [--json]
knowhow cando history <url>   |   knowhow cando publish <url>
```
`start` runs `node <repo>/apps/web-cache/dist/cli.js start`, `apps/search/dist/cli.js start`, `apps/poe-trade/dist/node/cli.js start`
(paths checked against each app's package.json `bin`) detached with stdout/stderr to the log file, waits for the daemon's
`api http://...` line and records a pid file. Sharing is **off** unless you pass `--share` (CanDo decision D10).
Registered through `params.context.Program` in `register()` (guarded + idempotent), like computer-use.

## Tests

```bash
npm test                 # compile + node:test against a fake HTTP server (every tool, error paths, CLI registration)
CANDO_IT=1 npm test      # also: real web-cache daemon + local origin on temp ports/dirs (needs a built ~/dev/cyg)
```

## Future: in-process node

Running a libp2p CanDo node inside Knowhow would need an ESM bridge (`import()` of `@tyvm/cando-node`, Node 24) or
a separate worker process; the daemon approach avoids that and keeps one long-lived process owning stores and DHT
state across CLI invocations. The tool layer (`callDaemon`) is the only seam to swap.
