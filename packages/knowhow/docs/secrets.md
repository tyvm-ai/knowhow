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
3. **a passphrase source, only if the group opted in** (`groups.json` → `"passphraseSource": "keychain"`).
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
