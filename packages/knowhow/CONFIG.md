
Here is an overview of examples from various `knowhow.json` configuration files found, illustrating the configuration capabilities that Knowhow supports:

---

## General Configuration Template

```json
{
  "promptsDir": ".knowhow/prompts",
  "plugins": [
    "embeddings",
    "language",
    "vim",
    "github",
    "asana",
    "jira",
    "linear",
    "download",
    "figma"
  ],
  "sources": [
    {
      "input": "src/**/*.mdx",
      "output": ".knowhow/docs/",
      "prompt": "BasicCodeDocumenter"
    }
  ],

  // Generate embeddings from a series of files on your machine
  // Remote knowhow with the kb id allows you to leverage knowhow upload
  "embedSources": [
    {
      "input": ".knowhow/docs/**/*.mdx",
      "output": ".knowhow/embeddings",
      "chunkSize": 2000,
      "remoteType": "knowhow",
      "remoteId": "141d9c4d-1589-4ccc-bf39-031f4259b89f"
    }
  ],

  // Define aditional agents you can interact with via chat
  "agents": [
    {
      "name": "linter",
      "description": "Clean up your code",
      "instructions": "Read the files that are loaded via vim plugin and provide debugging and linter suggestions"
    }
    {
      "name": "Codebase Helper",
      "description": "Helps you code",
      "instructions": "Codebase helper, use files and tools to help us code",
      "model": "gpt-4-1106-preview",
      "tools": [
        {
          "type": "code_interpreter"
        }
      ],
      "files": [
        ".knowhow/docs/**/*.mdx"
      ]
    }
  ]
}
```

## Video Download Support
```json
  "embedSources": [
    {
      "input": "https://www.youtube.com/shorts/BYuMBK5Ll-s",
      "output": ".knowhow/embeddings/video.json",
      "chunkSize": 2000,
      "kind": "download"
    }
  ],
```

## MCP Setup

```json
  "mcps": [
    {
      "name": "browser",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-puppeteer"]
    }
  ],
```

MCP server processes do **not** inherit your whole shell environment. They get a minimal
safe set (`HOME, PATH, SHELL, TERM, USER, LOGNAME`) plus their `env` block. Values in `env` and
`authorization_token` can be literals or secret references:

```json
    {
      "name": "github",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "vault://dev/GITHUB_TOKEN" },
      "inheritEnv": ["HTTPS_PROXY"]
    }
```

- `env://NAME`, `file:///path`, `vault://group/NAME` (alias `secret://`) are resolved at connect time.
  With `@tyvm/knowhow-module-keychain` in `modules`, `keychain://service/account`, `op://vault/item/field` and `bw://item/field` work as well.
- `inheritEnv: ["A", "B"]` passes only those parent variables; `inheritEnv: true` restores the old behaviour (full env)

**Do not put literal credentials in `knowhow.json`** (MCP `env`, `authorization_token`, headers, API keys).
Config files are plain text, often committed or backed up, and are written with mode `0600`.
Use references instead. To convert an existing config:

```bash
knowhow config migrate-secrets                 # dry run: lists entry paths only, writes nothing (exit code 2 if literals found)
knowhow config migrate-secrets --apply         # stores values in the vault (group "mcp") and rewrites the config to vault:// refs
knowhow config migrate-secrets --global --apply --group mcp --include-model-providers
```

A one-time warning is printed to stderr when a loaded config contains literal credentials (entry paths only, never values).
Silence it with `KNOWHOW_SUPPRESS_SECRET_WARNING=1`. `--apply` leaves a `knowhow.json.bak` (mode `0600`) that still holds the old
values - delete it after verifying.

MCP servers run through `npx`/`bunx`/`pnpm dlx` should pin a version (`pkg@1.2.3`); unpinned packages produce a warning
(`KNOWHOW_SUPPRESS_MCP_PIN_WARNING=1` to silence). The default `browser` MCP is pinned and `autoConnect: false` (opt-in; connect it on demand).

### Installing and updating npx-based MCP servers (pinned)

Config never stores `@latest`, a dist-tag or a range for an `npx`/`bunx`/`pnpm dlx` MCP package: the version is
resolved once, through the npm registry, to an **exact version**, which is written to `knowhow.json` together with the
registry's `integrity` (SRI) string. Updating is an explicit, reviewable step.

```bash
knowhow mcp install @playwright/mcp                 # resolves @latest -> pins @playwright/mcp@x.y.z (+ integrity)
knowhow mcp install @playwright/mcp@^0.0 --dry-run  # a range/tag is an input only; shows the exact pin, writes nothing
knowhow mcp install some-mcp --name foo --env FOO=vault://mcp/FOO --arg --flag --no-auto-connect -y
knowhow mcp install some-mcp --update               # re-resolve an existing entry and re-pin it

knowhow mcp update                                  # all pinned npx entries: prints "name: 1.0.0 -> 1.1.0", asks, writes
knowhow mcp update foo --to 1.2.3                   # one entry, to a specific version (tag/range resolved to exact)
knowhow mcp update --dry-run                        # plan only
knowhow mcp update foo --remote --url https://...   # unchanged: update a server stored in the knowhow backend
```

- If a pinned version is republished with a **different integrity**, `mcp update` reports `integrity-changed` as a warning and does
  not apply it automatically.
- Non-interactive use needs `--yes`; without it the command fails closed. If npm or the registry is unreachable the command fails and
  leaves the config untouched.
- `knowhow mcp add` pins an unpinned npx package the same way (and never persists `@latest`).
- **Migration:** existing unpinned entries keep working and keep the warning. Run `knowhow mcp update` once to pin them
  (an unpinned entry is shown as `pin`).

### Token files (`authorization_token_file`)

`authorization_token_file` accepts a plain path **or a secret reference** (`vault://group/NAME`, `keychain://...`, `env://`, ...), which is
resolved through the secrets service and never read from disk. `knowhow config migrate-secrets` (dry run by default, `--apply` to write)
moves the contents of referenced token files into the vault (group `mcp`, name `<SERVER>_TOKEN`) and rewrites the entry to a `vault://mcp/...` reference;
it never prints token contents. Delete the leftover plaintext file afterwards. Login tokens and `grafana.secret` are handled by `knowhow secrets migrate-jwt` (see docs/secrets.md); any other token file that remains is kept at mode `0600` (a one-line warning is printed when they had been widened; skipped on Windows).

### Module installs (`knowhow modules`)

Each installed module's resolved version and integrity are recorded in `<.knowhow dir>/modules.lock.json` (local `.knowhow`, or `~/.knowhow` with `--global`) and verified
before the module is loaded. A mismatch refuses to load the module; review it, then run `knowhow modules trust <module>` (`-y` for non-interactive use).
**Strict by default:** a module with no lock entry is refused. Install it with `knowhow modules install <module>` (which records the lock) or review it and
run `knowhow modules trust <module>`. To restore the old behaviour (warn, then lock on first load) set `KNOWHOW_MODULES_LOCK=warn`.

**Capabilities.** A module declares what it needs in its `package.json`:

```json
{ "knowhow": { "capabilities": { "shell": true, "network": ["api.example.com"], "filesOutsideProject": false, "secrets": true } } }
```

`network` is `true` (any host), `false`, or a list of hosts. A module that declares nothing is treated as needing **everything**. The approved set is stored in
`modules.lock.json`. If an install/update or a load finds a module with MORE than was approved, it is refused ("+ shell") until you run
`knowhow modules trust <module>`, which shows the diff and asks (non-interactive: `--yes`). Narrowing is accepted silently.
These declarations are consent and audit, not a sandbox: a module is still arbitrary Node code running in the CLI process.

If the package ships an `npm-shrinkwrap.json` / `package-lock.json`, its dependencies are installed with `npm ci` against it and the lockfile's sha256 is recorded
and re-checked on load. Packages without a lockfile install with a warning (transitive dependencies are not pinned).

### Frontend login origins (`trustedFrontendOrigins`)

`knowhow login` only follows a browser-login redirect to the official frontends, plus any origin you list here in `~/.knowhow/knowhow.json`
(the user config; a project `.knowhow/knowhow.json` is **not** read for this):

```json
{ "trustedFrontendOrigins": ["https://app.example.com", "http://localhost:3000"] }
```

Entries must be `https://` (`http://` only for localhost/loopback), with no username/password; any path is dropped. The trusted origin is never derived from the
API URL or `KNOWHOW_FRONTEND_URL`.

### MCP `autoConnect`

An MCP server only auto-connects when it is pinned (an exact version and a recorded integrity from `knowhow mcp install`). An unpinned `npx`/`bunx`/`pnpm dlx`
server never auto-connects, even with `autoConnect: true` (a warning explains how to pin it). Servers that run your own `command` or a URL still
need an explicit `autoConnect: true`.

### `knowhow hash --run`

`--run "<command>"` is run without a shell (arguments are split like a shell would, but `&&`, `|`, `;`, `$(...)`, redirects are refused).
Add `--shell` to run it through `/bin/sh -c` when you really need shell syntax.

See [docs/secrets.md](./docs/secrets.md) for `knowhow secrets` / `knowhow env`.

## Expose Tools to Knowhow Site via workers
> **Shell access is off by default.** `knowhow worker` does not expose `execCommand`, `executeScript`/`startScript` or `workerExec`
> unless you pass `--full-access` (all tools, the previous behaviour) or list them explicitly in `worker.allowedTools` (an explicit list is always honoured).
> A one-line notice at startup says which mode the worker is in. Cloud / sandbox workers that need a shell should be started with `knowhow worker --full-access`.
> Note: a `worker.allowedTools` list written by an older version already contains `execCommand`; remove it from that list to disable shell.

> **`worker.secrets`** (sandbox only): `["vault://group/NAME", "env://HOST_VAR", { "ref": "vault://g/N", "env": "ENV_NAME" }]` are resolved on the host and passed to the sandbox container as env vars. `--sandbox` mounts only a read-only allow-list of `~/.knowhow` and keeps node modules in a `knowhow-modules-<key>` volume. See [WORKER.md](./WORKER.md#docker-sandbox-mode---sandbox) and [docs/secrets.md](./docs/secrets.md).

After you've connected via `knowhow login` you can connect tools from your local machine
Run `knowhow worker` to generate a block like below. Edit it to include the tools you want to expose.
Then run `knowhow worker` again to connect
```json
  "worker": {
    "allowedTools": [
      "embeddingSearch",
      "finalAnswer",
      "callPlugin",
      "readFile",
      "readBlocks",
      "patchFile",
      "lintFile",
      "textSearch",
      "fileSearch",
      "writeFileChunk",
      "createAiCompletion",
      "listAllModels",
      "listAllProviders",
      "getPullRequest",
      "getPullRequestBuildStatuses",
      "getRunLogs",
      "getPullRequestBuildFailureLogs",
      "addLanguageTerm",
      "getAllLanguageTerms",
      "lookupLanguageTerm",
      "mcp_0_puppeteer_navigate",
      "mcp_0_puppeteer_screenshot",
      "mcp_0_puppeteer_click",
      "mcp_0_puppeteer_fill",
      "mcp_0_puppeteer_select",
      "mcp_0_puppeteer_hover",
      "mcp_0_puppeteer_evaluate"
    ]
  },
```

## Custom Models Via LMS Studio
```json
  "modelProviders": [
    {
      "url": "http://localhost:1234",
      "provider": "lms"
    }
  ],
```

## Model provider API keys from the vault / keychain
`apiKey` and `headers` values in `modelProviders` can be secret references. They are resolved in memory,
never written to `process.env`, and `apiKey` takes precedence over `envKey`. A reference that can't be resolved
gives a warning, and only that provider is skipped.
```json
  "modules": ["@tyvm/knowhow-module-keychain"],
  "modelProviders": [
    { "provider": "openai", "apiKey": "vault://ai/OPENAI_API_KEY" },
    {
      "provider": "gateway",
      "url": "https://llm.internal",
      "apiKey": "keychain://knowhow/GATEWAY_KEY",
      "headers": { "X-Team-Token": "op://Eng/Gateway/team-token" }
    }
  ],
```
See [docs/secrets.md](./docs/secrets.md) for `secrets push`, `rekey` and keychain-backed vault passphrases.

## Secret redaction and other API keys
Secret values (sensitive env vars, resolved `env://`/`vault://` refs, unlocked vault groups and well-known
token shapes) are replaced with `[REDACTED:<ref>]` in tool output, model messages, saved sessions and
synced tasks. To turn this off, set `KNOWHOW_REDACT_SECRETS=0` or:
```json
  "redactSecrets": false,
```
The Google search tool key and cx can be references. Without them, the env vars
`GOOGLE_SEARCH_API_KEY`/`GOOGLE_SEARCH_CX` are used, then an already-unlocked `vault://tools/...`:
```json
  "googleSearch": { "apiKey": "vault://tools/GOOGLE_SEARCH_API_KEY", "cx": "env://GOOGLE_SEARCH_CX" },
```
Use `knowhow secrets audit [--fix] [--push]` to find and scrub secrets that already leaked into task files.
See [docs/secrets.md](./docs/secrets.md).

## Agent Tasks: rename all video files in a folder
```
  "sources": [
    {
      "input": ".knowhow/downloads/**/*.webm",
      "output": ".knowhow/organized/",
      "prompt": "FSOrganizer",
      "agent": "Developer"
    }
  ],
```

Prompt Example:

```
We have this file, we want to generate a nice name for it, please copy the file to .knowhow/org/{better file name}

 {text}
```

## knowhow generate: meeting transcripts
```json
  "sources": [
    {
      "input": "./meetings/**/*.mov",
      "output": "./meetings/ai-notes/",
      "prompt": "MeetingNotes"
    },
    {
      "input": "./meetings/TaskRelatedCall/transcript.txt",
      "output": "./meetings/tasks/RewardsTasks.txt",
      "prompt": "AsanaTasks"
    },
    {
      "input": "./meetings/EngineeringCall/transcript.txt",
      "output": "./meetings/tasks/SchemaChanges.txt",
      "prompt": "Schema"
    }
  ],
```


Use the source block alongside `knowhow generate` to process a pipeline of files, applying prompts to generate documentation or other artifacts. This example demonstrates the configuration for processing meeting recordings, and then running prompts on the resulting transcripts.

I've been using `CMD+SHIFT+5` to record meetings and then using the `sources` block to process the recordings into notes and tasks.

When a .mov or audio file is an input, it will automatically create a transcript.txt in the same directory, so we can leverage that txt input in the next step. The pipeline is useful for apply one or more prompts to one or more input files.

## knowhow embed: documentation embeddings
```json
  "embedSources": [
    {
      "input": "./documentation/docusaurus/docs/dev-docs/**/*.md",
      "output": ".knowhow/embeddings/strapi-docs.json",
      "chunkSize": 2000
    }
  ]
```

## knowhow embed: codebase embeddings
```json

  "embedSources": [
    {
      "input": "./packages/p2p/src/**/*.ts",
      "output": ".knowhow/embeddings/p2p.json",
      "chunkSize": 2000
    },
    {
      "input": "./packages/openai_proxy/src/**/*.ts",
      "output": ".knowhow/embeddings/openai_proxy.json",
      "chunkSize": 2000
    },
    {
      "input": "./packages/contracts/src/**/*.sol",
      "output": ".knowhow/embeddings/contracts.json",
      "chunkSize": 2000
    }
  ],
```
You can use `knowhow embed` to generate json embeddings from a set of files. If you want to run a prompt on the input, before embedding, you set an optional `prompt` field to match the filename of the prompt stored in your `.knowhow/prompts` directory.

These embeddings are leveraged by the chat in `knowhow chat` or by the agents to accomplish their tasks

## knowhow embed: asana tasks
```
  "embedSources": [
    {
      "input": "https://app.asana.com/0/111111111111111/list",
      "output": ".knowhow/embeddings/asana.json",
      "remote": "mybucket",
      "remoteType": "s3",
      "kind": "asana",
      "chunkSize": 2000
    }
  ],
```


Any plugin that implements the embedding function, can generate embeddings if you set the `kind` field to the plugin name. The `remote` field is optional, and if set, the embeddings will be uploaded to the specified S3 bucket via `knowhow upload`.

You can download remote embeddings via `knowhow download` and use them in your local environment.

For downloads we support the following remote options:
- s3
- github* - downloads files

For uploads we support the following remote options:
- s3
- github* - use git lfs to commit the embeddings to your repository


## knowhow embed: github embeddings
```
  "embedSources": [
    {
      "input": "./src/**/*.ts",
      "output": ".knowhow/embeddings/knowhow.json",
      "chunkSize": 2000,
      "remote": "micahriggan/knowhow",
      "remoteType": "github"
    }
  ],
```
Here's an example where you could download embeddings from github. As the code updates occasionally I'll run `knowhow embed` and commit the updated embeddings.

## Plugins
```json
{
  "plugins": [
    "embeddings",
    "language",
    "vim",
    "github",
    "asana",
    "jira",
    "linear",
    "download",
    "figma",
    "notion"
  ],
}
```
Plugins are used to resolve urls or other references to data that the AI can use. For example, the `asana` plugin can be used to resolve tasks and projects from Asana, and the `figma` plugin can be used to resolve design files from Figma.

The language plugin allows you to define hotkeys that resolve to larger blocks of texts or files, or urls. For example, you can define a language entry `#asana` that resolves to a link to your current asana task, so that you can easily load that without pasting the link each time.


## knowhow chat:
After generating embeddings, you can use `knowhow chat` to speak with a base agent, that does not have any tools, but does have plugins.

You can use `agent` once you're in a chat to start talking to a Developer agent, that has a prompt and tools designed to help develop software.
You can use `agents` to see a list of configured agents you can speak with.
If you need multi-line input you can use `multi` to open a multi-line editor.

There are many commands you can call from a chat session, try TAB to see a list of available options.


### knowhow chat: custom agents
```json
  "agents": [
    {
      "name": "Example agent",
      "description": "You can define agents in the config. They will have access to all tools.",
      "instructions": "Reply to the user saying 'Hello, world!'",
      "model": "gpt-4o-2024-08-06",
      "provider": "openai"
    }
  ],

```
You can configure new agents via the config above. This would create a new option when you use `agents` in a chat session.

## Git plugin: agent change history (`gitPlugin`)

The `git` plugin records every agent edit (and, with attribution, the files a shell command changed) as a commit on one `timeline`
in `.knowhow/.git`. It never writes your work tree and never touches your project's own `.git`. Plain `git log`/`git status` on
`.knowhow/.git` are not meaningful any more; use the `knowhow history` commands:

```
knowhow history log [--agent <taskId>] [--path <p>]       # who changed what
knowhow history diff --agent <taskId>
knowhow history restore <path> [--at <sha> | --before-agent <taskId>] [--apply]   # one file back (dry run unless --apply)
knowhow history revert --agent <taskId> [--apply]          # undo one agent's changes, keep other agents' later changes
knowhow history reset [--drop-legacy] [--apply]            # shrink: re-root the timeline to one commit
knowhow history doctor [--full]
```

Reading the raw repo still works, e.g. `git --git-dir .knowhow/.git log timeline -- <path>`.

```json
  "gitPlugin": {
    "maxFileMb": 25,
    "include": ["scripts/tmp/**", "data/generator/"],
    "autoMaintain": true,
    "maxRepoMb": 300
  },
```
- `maxFileMb`: files larger than this are never tracked or transported (default 25).
- `include`: paths (directory, file or glob, relative to the project) that stay tracked although the project's `.gitignore` ignores
  them. The size cap and the secret filter (`.env*`, `*.pem`, `*.key`, `node_modules`, `.knowhow`) still apply.
- `autoMaintain` (default `true`): at most once a day per project the plugin runs `gc --auto` in the background and, when `.knowhow/.git`
  is larger than `maxRepoMb` (default 300), re-roots the timeline to one commit of the current tree. Old V1 branches (`main`, `task/*`) are
  deleted in that step only when none of them changed in the last 24 hours and no lock/merge state exists. It never prunes recent objects.
  `false` turns all of it off. One log line says what ran.
- `timeline` is no longer read (the timeline plugin is the only git plugin); an old `"timeline": true` is harmless.
- Kill switches: `KNOWHOW_DISABLE_GIT_PLUGIN=1` in the environment, or `"plugins": { "disabled": ["git"] }`.

## Working-set auto-sync (`workingSetSync`)

When a task is synced to Knowhow (`syncRemote: true` / `/sync:remote`) and the cwd is a git repo with a remote, the CLI keeps the task's
**working set** (uncommitted + unpushed state, a "transport commit") uploaded in the background so it can be applied on another machine
or cloud worker. It is throttled, only uploads when the tree actually changed, never includes secrets (`.env*`, keys, `node_modules`, `.knowhow`,
`files[]` paths, files larger than `gitPlugin.maxFileMb`), and always flushes when the task completes.

```json
  "workingSetSync": {
    "enabled": true,
    "intervalSeconds": 60,
    "maxBytes": 209715200
  },
```

- `enabled` (default `true`): turn off with `false`, env `KNOWHOW_WORKING_SET_SYNC=0`, or `/sync:workingset off` (`on` / `status` also work).
- `intervalSeconds` (default `60`): minimum seconds between checks; after a bundle larger than 20 MB it is at least 300s. Env: `KNOWHOW_WORKING_SET_SYNC_INTERVAL`.
- `maxBytes` (default 200 MB): a working-set bundle larger than this is never uploaded.

## Lint Commands

```json
{
  "lintCommands": {
    "js": "eslint",
    "ts": "tslint $1 && tsc -p tsconfig.json"
  }
}
```
lintCommands are automatically run after an agent successfully patches a file, if the file extension matches. So you can configure the AI to receive feedback from tsc and the linter after modifying a TypeScript file. $1 will be replaced with the filepath that was patched.



## Language Plugin

Configured in `.knowhow/language.json`

Knowhow has a language file, which allows you to define additional context that is included when you use certain phrases in your messages. For instance, you could load a Pull Request when you say "My PR", or load a file from the codebase when you reference it. Languages have "terms" which then load various sources into context. Sources currently can be files, text, or github links.

I primarily use this to define terms like "frontend" or "backend" to load prompt files

## Example Language Definition

```
{
  "ui,frontend,component,page": {
    "sources": [
      {
        "data": [
          "./.knowhow/prompts/frontend.mdx"
        ],
        "kind": "file"
      }
    ]
  }
}
```


Here's and example of having a language term that triggers a plugin.
This example would load the diff of a PR every time we said "my pr"
```
{
  "knowhow config": {
    "sources": [
      {
        "kind": "file",
        "data": [
          ".knowhow/knowhow.json"
        ]
      }
    ]
  },
  "My PR": {
    "sources": [
      {
        "kind": "github",
        "data": [
          "https://github.com/tyvm-ai/knowhow/pulls/1"
        ]
      }
    ]
  }
}
```

## Language Plugin triggers on file edits
in  .knowhow/language.json you can trigger event driven language expansions
```
  ": any,useState<any[]>": {
    "events": ["file:post-edit"],
    "sources": [
      {
        "data": [".knowhow/prompts/any.mdx"],
        "kind": "file"
      }
    ]
  },

  "packages/client/src/generated/*,@tyvm/knowhow-api-client": {
    "events": ["file:pre-read"],
    "sources": [
      {
        "data": ["./packages/frontend/.knowhow/prompts/ClientHelp.mdx"],
        "kind": "file"
      }
    ]
  },

  "backend,route,controller,schema,api,server": {
    "events": ["user:say"],
    "sources": [
      {
        "kind": "file",
        "data": ["./packages/backend/.knowhow/prompts/backend.mdx"]
      }
    ]
  },

```

## Language Plugin commands
If you want the language plugin to run a command. Handled: true prevents the ai from seeing this output
```
  "/git": {
    "events": [],
    "handled": true,
    "sources": [
      {
        "kind": "exec",
        "data": [
          "git status"
        ]
      }
    ]
  },
```
