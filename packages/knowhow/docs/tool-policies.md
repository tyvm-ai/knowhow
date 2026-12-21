# Tool rules (`.knowhow/tool-policies.json`)

Tool rules are declarative **validate** and **filter** rules that run around every tool call.
They are separate from tool *grants* (`toolPolicy` / allowlists) and run **after** them:

1. grants / policies / role allowlists (synchronous, unchanged)
2. **tool rules** (this document)
3. registered wrappers and overrides, then the tool itself

Rules apply on every call path: `callTool`, `getFunction` (MCP server, scripts), tools that
only have an override, and each `multi_tool_use.parallel` sub-call.

**Requirements:** CEL rules need Node >= 20.19 (the CEL engine is ESM-only and runs in a worker thread).

## Files and layers

| Layer | Location |
|---|---|
| Repo | `<project>/.knowhow/tool-policies.json` |
| Personal | `~/.knowhow/tool-policies.json` |

The repo file is looked up from the current directory up to the nearest git root. Layers load
independently - you can have either one, both, or neither. **Every layer must allow a call.**
Rules can only restrict.

`.knowhow` is gitignored (and is often its own nested git repo), so the repo file is **not** part
of the project's git history and there are no gitignore or CLI-sync exceptions for it.
Share it through the Knowhow file store with the existing `knowhow files` command.

### Sharing the repo file with `knowhow files`

`knowhow files` syncs the entries of the `files` config in `knowhow.json`
(`{ remotePath, localPath, direction: "download" | "upload" | "sync" }`). Add an entry for the policy:

```json
{
  "files": [
    { "remotePath": "policies/tool-policies.json",
      "localPath": ".knowhow/tool-policies.json",
      "direction": "download" }
  ]
}
```

Then pull it (and re-run after it changes):

```bash
knowhow files .knowhow/tool-policies.json --download   # only this entry
knowhow files --download --dry-run                      # preview everything
```

The maintainer publishes it with `knowhow files .knowhow/tool-policies.json --upload`.
Rules are read at startup and on runtime reload, so restart (or reload) after pulling.
Anything pulled this way is repo-controlled content: it is CEL-only unless you opted in
(see below).

## Format

```json
{
  "version": 1,
  "rules": [
    { "tool": "*", "phase": "before", "action": "validate",
      "expression": "!(tool == 'execCommand' && args.command.contains('rm -rf'))" },
    { "tool": "listCards", "phase": "after", "action": "filter",
      "path": ["data", "cards"], "expression": "item.idBoard in context.boards" }
  ]
}
```

- `tool`: an exact tool name or `*`.
- `phase`: `before` (sees `args`) or `after` (also sees `result`).
- `action`: `validate` (must be true) or `filter` (keeps array items where true; `after` only,
  `path` points at the array, default is the root result).
- `evaluator`: defaults to `cel`.
- CEL variables: `tool`, `args` (named arguments; reserved args like `_ctx` and `__grantId` are
  removed), `result`, `item` (filters), `context` (`{ taskId, parentTaskId }` when known).

MCP tools (`mcp_*` and tools registered from MCP servers) return a raw MCP envelope. For these,
`result` in CEL is the decoded single text item (parsed as JSON when possible), and the envelope
is rebuilt after `after` rules. An error or multi-part MCP result is withheld.

## Fail closed and generic errors

A missing file means no layer. Anything else - unreadable file, dangling symlink, bad JSON, wrong
version, bad CEL, unsupported evaluator - **denies every tool call** with
`Tool policy could not be loaded`. Rule failures return only generic messages:
`Tool policy denied call before execution` / `Tool policy withheld result after execution`.
No expression, argument or result data is included.

## Trusted extensions vs. repo-selectable evaluators

Only `cel` is built in. Modules (trusted code) may register extra evaluators with
`Tools.registerToolRuleEvaluator(name, factory)`; they are code-level and are never loaded from a file.

- The **personal** file may use any registered evaluator.
- The **repo** file may use only `cel`. A repo file that names any other evaluator fails closed.
- To let your repo files use registered evaluators, opt in in **your own** `~/.knowhow/knowhow.json`:

```json
{ "toolRules": { "allowRepoExtensionEvaluators": true } }
```

The opt-in is read only from the home config; a project `knowhow.json` cannot grant it.
Privileged evaluators (for example ones that run scripts) should only be registered by modules
you trust, and you should leave the opt-in off for repos you do not control.

## Programmatic API

`Tools.registerToolRules(id, compiled)`, `removeToolRules(id)`, `getToolRulesIds()`,
`registerToolRuleEvaluator`, `getToolRuleEvaluators()`, `registerMcpToolNames(names)`;
`compileToolRules` and `loadAndRegisterToolRules` are exported from `services`.
The CLI loads the files at startup and again after modules and on runtime reload, so
module-registered evaluators are available.
