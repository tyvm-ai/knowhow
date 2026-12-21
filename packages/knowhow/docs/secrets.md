# Secrets, env groups & MCP env isolation

Knowhow has a small built-in secrets layer so API keys don't need to sit in your shell
environment, where every child process (MCP servers, tools, scripts) inherits them.

**No migration is needed.** Keys in your environment keep working. Plain values in
config stay literal. Everything below is opt-in.

## MCP env isolation (behaviour change)

Stdio MCP servers, and servers auto-started via `url` + `command`, **no longer inherit the
full parent environment**. A server process now gets:

1. A minimal safe set: `HOME, LOGNAME, PATH, SHELL, TERM, USER` (Windows: `APPDATA, PATH, USERPROFILE, …`)
2. Anything allowed by `inheritEnv`
3. The keys in its `env` block, with secret references resolved

```json
{
  "mcps": [
    {
      "name": "github",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "vault://dev/GITHUB_TOKEN" }
    },
    {
      "name": "needs-some-vars",
      "command": "my-server",
      "inheritEnv": ["AWS_PROFILE", "AWS_REGION"]
    },
    {
      "name": "legacy-needs-everything",
      "command": "my-server",
      "inheritEnv": true
    }
  ]
}
```

If a server used to rely on an inherited variable (e.g. `OPENAI_API_KEY`), you can fix it
in one of three ways:

- reference it: `"env": { "OPENAI_API_KEY": "env://OPENAI_API_KEY" }`
- allow-list it: `"inheritEnv": ["OPENAI_API_KEY"]`
- restore the old behaviour: `"inheritEnv": true`

`authorization_token` on URL MCPs also accepts a reference.

## Secret references

| Reference | Source |
|---|---|
| `env://NAME` | the current process environment (read at connect time) |
| `file:///abs/path`, `file://~/path` | trimmed file contents |
| `vault://group/NAME`, `secret://group/NAME` | local encrypted vault (`NAME` alone = `default` group) |
| `keychain://service/account` | OS keychain, from [`@tyvm/knowhow-module-keychain`](../../knowhow-module-keychain/README.md) |
| `op://vault/item/field` | 1Password CLI (`op read`), keychain module, when `op` is installed |
| `bw://item[/field]` | Bitwarden CLI (`bw get`), keychain module, when `bw` is installed |

References are resolved in memory right before a process is spawned or a connection is
opened. They are never written back to `process.env` or config. Strings that are not
references, including `https://…`, pass through unchanged. A missing secret fails with a clear
message, for example `Missing secret vault://ai/OPENAI_API_KEY — run: knowhow secrets set ai/OPENAI_API_KEY`.

References work in MCP `env` / `authorization_token` and in `modelProviders[].apiKey` / `headers`
(see [Model provider API keys](#model-provider-api-keys)).

### Provider modules (keychain, 1Password, Bitwarden)

Modules can add schemes by registering a `CredentialProvider` from their `register()` hook.
knowhow runs every configured module's `register()` before it connects MCP servers or
registers model providers, so module schemes resolve everywhere:

```ts
import type { CredentialProvider } from "@tyvm/knowhow";
export default {
  async register({ context }) {
    context.Secrets?.register({
      scheme: "op",
      async resolveMany(refs) { /* batch lookup; undefined = missing */ return {}; },
    } as CredentialProvider);
  },
  async init() {},
};
```

The bundled **`@tyvm/knowhow-module-keychain`** has no npm dependencies. It shells out to the
platform CLIs with no shell, and values only travel over stdin/stdout:

```jsonc
{ "modules": ["@tyvm/knowhow-module-keychain"] }
```

- `keychain://service/account` (`keychain://NAME` = service `knowhow`): macOS `security`,
  Linux `secret-tool` (libsecret), Windows `PasswordVault` via PowerShell.
  `knowhow secrets set keychain://knowhow/OPENAI_API_KEY` / `secrets rm keychain://…` work too.
- `op://…` is registered only if `op` is on `PATH`; `bw://…` only if `bw` is.
- `knowhow secrets keychain enable|disable|status`: see below.

## The local vault

Location: `~/.knowhow/secrets/` (override with `KNOWHOW_SECRETS_DIR`).

- `vault/<group>.enc`: one file per group, encrypted with scrypt (N=2^15) + AES-256-GCM via `node:crypto`
- `groups.json`: group metadata (`unlock` policy, description). Contains no values.
- `sessions/`: short-lived unlock sessions (see below)

The passphrase is read from a hidden TTY prompt. For CI/headless use, set `KNOWHOW_VAULT_PASSPHRASE`.

### Where the passphrase comes from (passphrase sources)

For each group, the vault tries these in order:

1. the key already unlocked in this process
2. the session cache (`session` groups only, see below)
3. **a passphrase source, only if the group opted in** (`groups.json` → `"passphraseSource": "keychain"` or
   `"1password"`, optionally with `"passphraseRef": "op://vault/item/field"` for 1Password).
   Sources are registered by modules (`Secrets.registerPassphraseSource({ name, get, store?, forget? })`).
   If the stored passphrase is wrong or missing, the vault warns and falls through.
4. `KNOWHOW_VAULT_PASSPHRASE`
5. hidden TTY prompt

With the keychain module:

```bash
knowhow secrets keychain enable ai    # verifies the passphrase, stores it as keychain item knowhow-vault/ai
knowhow secrets keychain status       # backend + which groups use it
knowhow secrets keychain disable ai   # removes the keychain item and the opt-in
```

Or with 1Password (needs the `op` CLI, signed in):

```bash
knowhow secrets 1password enable ai                                       # item knowhow-vault-ai (field password)
knowhow secrets 1password enable knowhow --ref op://Private/knowhow-vault/password  # your own item
knowhow secrets 1password disable ai                                      # archives only the default item
```

Or pick the store for your login token's group (`knowhow`) when you log in:

```bash
knowhow login --vault 1password                                   # or: keychain | prompt
knowhow login --vault 1password --vault-ref op://Private/knowhow-vault/password
```

`--vault` creates the `knowhow` group (one new-passphrase prompt, or none when the store already holds one) or moves an
existing group to the new store without prompting when its current store still opens it. `keychain` and `1password`
need `@tyvm/knowhow-module-keychain` installed and listed in `modules`; `1password` also needs `op` signed in.

These are per-group settings in `groups.json`, not top-level config:
`{ "groups": { "knowhow": { "unlock": "session", "passphraseSource": "1password", "passphraseRef": "op://Private/knowhow-vault/password" } } }`.
Without `passphraseRef`, the default item is created in your default vault, or in `$KNOWHOW_OP_VAULT` if set.

The keychain only holds the passphrase. The vault files themselves are unchanged, so the vault works
the same with or without the keychain: on a machine without the module, an opted-in group just prompts.
Exported bundles keep their own encryption, and importing never carries the opt-in over. Anyone who can
read that login-keychain item can decrypt the group, so leave `always` groups on prompt-only
unless you really want otherwise.

### Changing a passphrase: `rekey`

```bash
knowhow secrets rekey ai          # alias: migrate; prompts for old, then new passphrase (with confirm)
knowhow secrets rekey --all
```

For headless use, the old passphrase comes from the normal chain (e.g. `KNOWHOW_VAULT_PASSPHRASE`) and the
new one from `KNOWHOW_VAULT_NEW_PASSPHRASE`.

`rekey` decrypts with the old passphrase and re-encrypts with a fresh salt and the current KDF
parameters, so it also upgrades older envelopes. Writes are atomic (temp file + rename). It also refreshes
the session cache and, if the group uses the keychain, the stored keychain passphrase.

### Groups and unlock policy

| Policy | Behaviour | Use for |
|---|---|---|
| `session` (default) | unlock once; key cached for the session (8h default, `KNOWHOW_SECRETS_SESSION_TTL` seconds) | AI/API keys |
| `always` | prompt on **every** use, never cached | wallet / blockchain keys, prod creds |

```bash
knowhow secrets group chain --unlock always
```

### Delegation / child agents

When a `session` group is unlocked, knowhow sets `KNOWHOW_SECRETS_SESSION=<id>.<token>` in its
own process env. Sub-agents and workers it starts inherit that handle and reuse the
unlocked key without prompting. The session file holds the group keys encrypted with the
token, so neither the file nor the env var is enough by itself. MCP servers don't
receive the handle because of env isolation.

To share one unlock with a whole shell:

```bash
eval "$(knowhow secrets unlock ai)"   # exports KNOWHOW_SECRETS_SESSION
knowhow secrets lock                  # destroy the session
```

## Commands

### Migrate literal credentials out of `knowhow.json`

```bash
knowhow config migrate-secrets            # DRY RUN (default): lists entry paths and target refs, never values; exit 2 if literals found
knowhow config migrate-secrets --apply    # store in the vault, then rewrite the config to vault://mcp/<SERVER>_<KEY>
knowhow config migrate-secrets --apply --group work     # use another vault group
knowhow config migrate-secrets --global --apply         # ~/.knowhow/knowhow.json instead of ./.knowhow/knowhow.json
knowhow config migrate-secrets --include-model-providers --apply   # also modelProviders[].apiKey / headers
```

It scans `mcps[].env`, `mcps[].authorization_token`, `mcps[].headers`, (and with `--include-model-providers`
`modelProviders[].apiKey/headers`). Existing references and non-secret values (PATH, paths, ...) are left alone, and re-running is a no-op.
All values are written to the vault first; the config is only rewritten (mode `0600`, previous file kept as `.bak`, also `0600`)
after the vault write is verified, so a failure never leaves a half-migrated config. The `.bak` still holds the old literals: delete it once verified.
On load, knowhow warns (stderr, once per file, paths only) when literal credentials remain; set `KNOWHOW_SUPPRESS_SECRET_WARNING=1` to silence.

### Other commands

```bash
# store / inspect (values come from a hidden prompt or stdin, never argv)
knowhow secrets set ai/OPENAI_API_KEY
printf %s "$TOKEN" | knowhow secrets set dev/GITHUB_TOKEN
knowhow secrets list            # names only
knowhow secrets get ai/OPENAI_API_KEY   # prints value (for scripts)
knowhow secrets rm ai/OLD_KEY

# move existing env keys into a group (originals are left in your shell)
knowhow secrets import --from-env OPENAI_API_KEY,ANTHROPIC_API_KEY --as-group ai
knowhow secrets import --from-env GH_TOKEN --as-group dev --name-map GH_TOKEN=GITHUB_TOKEN

# encrypted backup (e.g. to a USB stick). Envelopes are copied still encrypted.
knowhow secrets export --out /Volumes/USB/knowhow.kvault [--groups ai,dev]
knowhow secrets import /Volumes/USB/knowhow.kvault

# copy a local secret into the remote org (or --user) vault; refuses to overwrite without --force
knowhow secrets push ai/OPENAI_API_KEY                     # remote name = OPENAI_API_KEY
knowhow secrets push keychain://knowhow/GH --name GITHUB_TOKEN --force
knowhow secrets push dev/NPM_TOKEN --user

# run things with a group injected only into that child process
knowhow env run ai -- npm test
knowhow env run ai,dev -- knowhow agent --input "..."
eval "$(knowhow env load ai)"   # export lines for your current shell (sh|fish|dotenv)
```

## Model provider API keys

`modelProviders[].apiKey` and `headers` values can be references:

```json
"modelProviders": [
  { "provider": "openai", "apiKey": "vault://ai/OPENAI_API_KEY" },
  { "provider": "my-gateway", "url": "https://llm.internal", "apiKey": "keychain://knowhow/GATEWAY",
    "headers": { "X-Team-Token": "op://Eng/Gateway/team-token" } }
]
```

- Resolved in memory when providers are registered. They are never written to `process.env`.
- `apiKey` takes precedence over `envKey`. Without `apiKey` the old `envKey`/env behaviour is unchanged.
  A plain string is also accepted, but prefer references.
- For URL providers the key is sent as `Authorization: Bearer <key>`.
- If a reference can't be resolved, knowhow warns `Skipping model provider '<name>': …`
  and carries on without that provider instead of crashing.

## Other API keys (tools, voices, `ai.ts`)

Code that used to read keys straight from `process.env` now uses `resolveSecretValue()`
(`src/services/secrets/resolveKey.ts`). It tries these sources in order:

1. An explicit config value or reference, for example `googleSearch.apiKey: "vault://tools/GOOGLE_SEARCH_API_KEY"`.
2. The environment variable, exactly as before. No migration is needed.
3. `vault://<group>/<NAME>` in groups that are **already unlocked**: the session cache, or unlocked
   in this process. It never prompts, and never opens `always` groups that aren't unlocked in-process.

| Feature | Names | Vault group searched first | Config |
|---|---|---|---|
| `googleSearch` tool | `GOOGLE_SEARCH_API_KEY`, `GOOGLE_SEARCH_CX` | `tools` | `googleSearch.apiKey`, `googleSearch.cx` |
| Custom voices (Gemini / xAI TTS) | `GEMINI_API_KEY`/`GEMINI_KEY`, `XAI_API_KEY` | `ai` | (provider config) |
| `ai.ts` (`openai()` / `openaiAsync()`) | `OPENAI_KEY`, `OPENAI_API_KEY` | `ai` | the registered `openai` provider's `apiKey` |
| GitHub / Copilot models | `GITHUB_TOKEN`, `GITHUB_COPILOT_TOKEN` | — | `modelProviders[].apiKey` (already config-driven through `envKey`) |

Values that are found are registered with the secret redactor (below). They are never written to `process.env`.

## Secret redaction (accidental exposure)

Agents should be able to *use* secrets without *seeing* them. Knowhow replaces known secret values with
`[REDACTED:<ref>]`, for example `[REDACTED:vault://ai/OPENAI_API_KEY]` or `[REDACTED:env://GITHUB_TOKEN]`.
The ref tells the agent what to use instead of the value.

**What is treated as a secret**
- Environment variables with sensitive names (`*_API_KEY`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, …),
  provided the value is at least 8 characters and isn't a placeholder.
- Every value resolved through `env://`, `vault://`, `file://` or a provider module.
- Values in vault groups that are already unlocked, which covers sub-agents that inherit the session.
- Well-known token shapes: Anthropic, OpenAI, Hugging Face, GitHub, AWS access keys and PEM private keys.
- URL-encoded, base64 and JSON-escaped forms of each value.

**Where redaction runs**
- `ToolsService.callTool`: on every tool result (`execCommand`, `readFile`, `grep`/`sed` output, MCP tools),
  before it reaches the model, events or logs. Tools still **execute with the real arguments**.
- The `SecretRedactionProcessor` in the default agent pipeline, at the `initial_call`, `pre_call`,
  `post_call` and `post_tools` stages. It covers user input, plugin context and values the model typed
  itself. Tool calls that are about to run are left untouched.
- Saved sessions (`.knowhow/chats/sessions`), `history.json`, the history index, and payloads synced to
  the knowhow site.

**Opting out:** set `KNOWHOW_REDACT_SECRETS=0` or put `"redactSecrets": false` in `knowhow.json`.

**How agents should use secrets**
- `knowhow env run <group> -- <cmd>` injects a group into a single child process.
- Use `$VAR` expansion inside commands (`curl -H "Authorization: Bearer $TOKEN"`) instead of printing values.
- Use `env://` or `vault://` references in config instead of literal values.
- Avoid `env`, `printenv`, `cat ~/.bashrc` or `grep KEY` style commands. Their output is redacted, but
  redaction is a safety net, not a guarantee. It can't catch values it doesn't know about, or values the
  model transforms (split, reversed, partially echoed).

## Hindsight redaction: `knowhow secrets audit`

This finds local task files that already contain secret values and, optionally, scrubs them. Output
shows only file names, secret *references* and counts. It never shows values.

```bash
knowhow secrets audit                                  # sessions + chat history (dry run)
knowhow secrets audit --processes                      # + .knowhow/processes/** logs
knowhow secrets audit --no-config                      # skip .knowhow config/state files (see below)
knowhow secrets audit --all                            # + ~/.knowhow
knowhow secrets audit --from-file ~/.bashrc.backup     # also look for values exported in a file
knowhow secrets audit --groups ai,prod                 # only these vault groups ('always' groups only when named)
knowhow secrets audit --fix                            # rewrite affected files atomically (alias --redact)
knowhow secrets audit --fix --push                     # also scrub synced tasks on the knowhow site
knowhow secrets audit --json                           # machine-readable (names and counts only)
knowhow secrets audit path/to/file-or-dir              # explicit targets
```

By default the audit also scans `.knowhow` config and state files (`knowhow.json`, its `.bak*` copies, legacy `.jwt*` / `grafana.secret` leftovers, `tasks/`, `docs/`, `prompts/`).
It never scans the vault, key files (`id_*`, `*.pem`, `*.key`, `*.enc`), `.git` or `node_modules`. Files the CLI reads at runtime (config, token files) are
**report only**: `--fix` will not rewrite them; use `knowhow config migrate-secrets --apply` instead.

### The `.knowhow/.git` timeline: `knowhow history audit`

The timeline keeps a copy of every file an agent edited, including secrets pasted into ordinary files. It is disposable and is compacted periodically.
`.knowhow/.git` is created `0700` (files `0600`) and repaired at start-up and by the daily maintenance (not on Windows).

```bash
knowhow history audit                          # path, commit, agent, line, rule: never the value. Exit code 2 when something is found
knowhow history audit --json
knowhow history audit --apply                  # asks, then compacts the timeline AND deletes the pushed working sets of the affected tasks
knowhow history audit --apply --yes --prune-now   # non-interactive; --prune-now drops old objects immediately
knowhow history audit --apply --no-working-sets   # compaction only
```

Working sets are pushed to the knowhow site automatically; `--apply` calls `DELETE /api/task-workspaces/{taskId}/working-set` for each affected task that was synced.
Compaction keeps the current work tree, so a secret that is **still in a file** is flagged: remove it (use a vault reference) and rotate the key.

**Where the values to look for come from**
- Sensitive env values (turn off with `--no-env`).
- Vault groups. Session groups are unlocked as needed, and `always` groups are only checked when named
  with `--groups` (turn off with `--no-vault`).
- `--from-file` env files (comma-separated list). Only entries that look like secrets are used:
  paths, shell settings (`PATH`, `GOPATH`, `FZF_*`, …), plain URLs and hostnames, emails, public `0x`
  addresses and values that reference other variables are skipped, and listed with the reason.
  URLs that carry credentials or tokens are kept. Pass `--all-names` to use every entry.
- Token patterns (turn off with `--no-patterns`).

**Fixing files**
- JSON files are redacted structurally, so the files stay valid JSON.
- Other files get a plain text replacement.
- Files are rewritten atomically and keep their mode.
- No unredacted backups are kept unless you pass `--backup`.
- A dry run with findings exits with code 2.

**`--push`**
- Applies to sessions whose `knowhowTaskId` is a remote task UUID (local-only sessions store their own
  slug there and are reported as local only). It fetches the remote threads, redacts them, and
  replaces only the threads that changed (with `expectedLength`, so a concurrent writer gets a 409
  instead of being overwritten). The task `result` is redacted too.
- Without `--fix` it only reports.

**`--remote` (opt-in): audit the backend**

The plain `audit` only reads local files. `--remote` scans what the knowhow site stores, including
tasks whose local files are long gone. It walks every chat session, then the session's messages, then
each task (including child tasks). For each, it scans the chat request and response text, the task
`response`, and the **full** task threads.

```bash
knowhow secrets audit --remote                                   # the current login's org (dry run)
knowhow secrets audit --remote --org <orgId>                     # another org: CLI public-key exchange, nothing stored
knowhow secrets audit --remote --jwt-file path/to/.jwt           # or an explicit token
knowhow secrets audit --remote --groups ai,chain-keys --json > report.json
knowhow secrets audit --remote --since 2026-11-01 --limit 50     # incremental / partial
knowhow secrets audit --remote --restart                         # ignore saved progress
knowhow secrets audit --remote --fix                             # redact threads + responses remotely
```

- **Resumable.** Progress is saved to `~/.knowhow/secrets/audit-remote-<org>.json` (mode 600, names and
  counts only). Re-runs skip sessions whose `updatedAt` hasn't changed. Change the path with
  `--state-file`.
- **Bounded concurrency and retries.** Use `--concurrency` (default 3). Requests back off on
  429/5xx errors.
- **Findings** include the task id, session title, `threads[i][j]` with the role and tool name, the
  kind (`threads`, `task.response`, `chat.request`, `chat.response`), labels × counts, and whether
  the API can fix it.
- **Coverage.** `GET /chat/sessions` currently returns only the newest **200** sessions. When that cap
  is hit, the report sets `coverage.capped: true`, and older sessions are not reachable until the
  backend paginates.

| Location | `--fix` can redact? |
| --- | --- |
| Task threads (tool calls and results) | yes. Per-thread replace; inline-stored tasks fall back to a full task update, which migrates them to row storage |
| Task `response` | yes, as `result` on the replace. Note that this also marks the task completed |
| Assistant chat response (`OrgUserChatMessage.response`, `OrgMessage.response`) | yes, rewritten from the task's redacted `result` (not for child tasks) |
| User chat request (`OrgUserChatMessage.request`), `OrgMessage.content` | **no**, there is no endpoint (only deleting the message or session) |
| Pending messages, sessions beyond the 200 cap | **no** |

**Not covered**
- Old copies in the `.knowhow/.git` timeline history.
- Provider-side request logs.
- Remote chat requests and pending messages (see the table above).
- Anything that has already been exfiltrated.

## Public / non-sensitive values (allowlist)

Some vault entries aren't secrets: emails, usernames, hosts, workspace ids. Mark them **public** so they
are stored and injected as usual but never redacted:

```bash
knowhow secrets mark work/TVM_EMAIL work/JIRA_USER ygg/YGG_USERNAME   # public (not redacted)
knowhow secrets mark work/JIRA_USER --sensitive                     # undo
knowhow secrets set work/SUPPORT_EMAIL --public                     # store as public
knowhow secrets list                                                # shows [public: not redacted]
```

The public list is stored in the group metadata (`groups.json`, `public: [...]`), never with values.
You can also allowlist refs in `knowhow.json`:

```json
{ "redactIgnore": ["vault://work/TVM_EMAIL", "env://JIRA_USER", "JIRA_HOST", "vault://ygg/*_EMAIL"] }
```

Entries can be `vault://group/NAME`, `env://NAME`, a bare `NAME` (any source) or a `*` glob. For a
single run, use `secrets audit --ignore <refs>`.

Even without marking, vault values that are plainly public are not tracked: emails, URLs or hosts
without credentials, and `0x` addresses. The exception is a credential-like name (`*_API_KEY`,
`*_PASSWORD`, …). `secrets audit --all-names` tracks them anyway, but it never tracks entries
marked public.

**Redaction does not make a leaked key safe again: rotate it.**

## Backend / cloud workers

Cloud-hosted MCPs keep using the org secret vault (`knowhow mcp secrets --remote`,
`secretMapping`). The backend merges those values into the MCP's explicit `env`, so they
are unaffected by env isolation. Use `knowhow secrets push` to copy a local secret into the
org vault (`--user` for your user vault) without it going through your shell history:

- The remote name defaults to the last path segment (`ai/OPENAI_API_KEY` → `OPENAI_API_KEY`). Use `--name` to override it.
- If the name already exists, push **fails with exit code 1** unless you pass `--force`, which updates it.
- It needs `knowhow login`.

The knowhow-web backend reads its own secrets through `getSecret()` (`src/util/secretEnv.ts`).
With `KNOWHOW_SCRUB_ENV=true`, it captures them at boot and deletes them from `process.env`, so
spawned processes never inherit them. It also supports `NAME_FILE=/run/secrets/...`.

## Login tokens (JWTs) live in the vault

`knowhow login` no longer writes `.knowhow/.jwt*`. The token is stored encrypted in the global `knowhow` vault
group, in one entry per **API server and org**: `vault://knowhow/JWT_<HOST>_<ORG>`, for example
`JWT_API_KNOWHOW_TYVM_AI_50175DCA_32E6_4E2E_A43F_310FCA5739BB` or `JWT_LOCALHOST_4000_<ORG>` (anything outside
`[A-Z0-9]` becomes `_`). The first login creates the group and asks for a new passphrase. There is no fallback to
token files.

The vault is shared by every project on the machine and most projects call their prod remote `origin`, so the entry
is never named after the remote alone. Two projects on different orgs (or the same remote name pointing at
different servers) get separate entries and cannot read or overwrite each other's token. Logging in or switching
org writes the entry for the token's **own** org claim; the remote's `orgId` decides which entry a project reads.

- **Order:** the `KNOWHOW_JWT` env var (cloud workers, CI, sandboxes) always wins, then a custom `jwtRef` on the
  remote (any value other than the automatic one), then `JWT_<HOST>_<ORG>` for the remote's `orgId`.
- **Org check:** every read rejects a token whose org claim differs from the org the project expects, so you get a
  "please log in" instead of another org's token. Renewal and token reuse between processes are scoped the same way.
- **Legacy entries:** older versions used `vault://knowhow/JWT_<REMOTE>` (`JWT_ORIGIN`, `JWT_DEV`, ...). They are still
  read as a fallback, but only when the token's org claim equals the expected org. They are never overwritten.
- **Unlocking:** `knowhow chat`, `agent` and `worker` print `secrets are required, unlocking: ai, knowhow` and
  ask for the passphrase once (reused for groups sharing it). Without a TTY and with a locked vault they fail with
  `run knowhow secrets unlock <groups>`. Nothing is unlocked when `KNOWHOW_JWT` is set and nothing else needs the vault.
- **Migration:** `knowhow secrets migrate-jwt` (dry run, never prints a value), then
  `knowhow secrets migrate-jwt --apply [--global] [--overwrite]`. It imports every `.knowhow/.jwt*` (including odd
  names such as `.jwt.prod`) and `.knowhow/grafana.secret` into the `knowhow` group, sets `jwtRef`, drops `jwtPath`,
  rewrites MCP `authorization_token_file: ".knowhow/.jwt"` to a `vault://` ref and then deletes the files.
  Nothing is deleted unless the vault write succeeded; it is safe to re-run. Each token goes to `JWT_<HOST>_<ORG>`
  (org from the token, else the remote's `orgId`). It also upgrades config that still points at a legacy
  `vault://knowhow/JWT_<REMOTE>` ref: the value is copied to the scoped entry only when its org matches the project,
  and an MCP ref follows the host of the MCP's URL (so an MCP on the dev server gets the dev entry). When the org
  for a host is unknown it prints a warning: run `knowhow login --remote <name>` and re-run.
- **Agents and scripts:** `knowhow auth token [--remote dev|prod|<name>]` prints the token (stdout only; the
  output filter redacts it in agent transcripts). `knowhow auth claims` prints org, user, scopes and expiry and
  never the token. Exit codes: 3 vault locked, 4 not logged in, 5 token expired. `knowhow auth token --identity`
  mints a short-lived token from the registered Ed25519 identity (unattended machines; no vault, nothing written).
- **Other values:** `grafana.secret` in config accepts `vault://knowhow/GRAFANA_SECRET`.

## Secrets for sandbox workers (`worker.secrets`)

`knowhow worker --sandbox` never mounts the vault (`~/.knowhow/secrets`, `keys`, `keystores`) and never passes
`KNOWHOW_VAULT_PASSPHRASE`. If the worker needs a few secrets, list them in `knowhow.json`:

```json
"worker": { "secrets": ["vault://ai/OPENAI_API_KEY", { "ref": "vault://ci/NPM_TOKEN", "env": "NODE_AUTH_TOKEN" }, "env://HOST_VAR"] }
```

The host resolves each ref (unlocking the vault as usual), logs the env var **names** only, and hands the values to
`docker run` through its process environment (`-e NAME`, so they are not on argv). Reserved names
(`KNOWHOW_VAULT_PASSPHRASE`, `KNOWHOW_JWT`, `KNOWHOW_API_URL`), invalid names and duplicates are rejected, and a ref
that cannot be resolved stops the start. Values are stored in the container config: anyone who can run `docker inspect`
on the host can read them. See [WORKER.md](../WORKER.md).

## Secret agent socket (deferred)

A unix-socket agent (`knowhow secrets agent`, like `ssh-agent`) was considered and deliberately **deferred**.
Today the session file plus the inherited `KNOWHOW_SECRETS_SESSION` handle already shares unlocks with child
agents and shells, with the key split between file and env. A long-running daemon would add lifecycle
management, peer authentication on the socket and Windows named-pipe differences, which is more risk than
benefit right now. If it's added later, the plan is to have `SecretsSession` try the socket first and fall back
to the session file, so nothing changes for existing setups.

## Not yet implemented

- Secret agent socket (see above)
- `rekey` of `always` groups that share a passphrase in a single prompt (each group prompts separately)
