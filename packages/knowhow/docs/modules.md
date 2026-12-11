# Modules: installing and pinning versions

```bash
knowhow modules install <name>            # latest; saved in the config as "<name>"
knowhow modules install <name>@1.2.3      # PINS exactly 1.2.3; saved in the config as "<name>@1.2.3"
knowhow modules install <name>@^1.2.0     # semver range
knowhow modules install <name>@next       # dist-tag
knowhow modules install --global ...      # ~/.knowhow instead of ./.knowhow
```

Saving to the config (`modules` in `.knowhow/knowhow.json`, or `~/.knowhow/knowhow.json` with `--global`) is the default;
there is no `--save` flag. The spec is stored exactly as you typed it.

| Command | Behaviour with pinned entries |
|---|---|
| `modules install <spec>` | Installs that spec. An existing config entry for the **same package** (pinned or not) is **replaced**, never duplicated. |
| `modules install` (no args) | Installs every npm entry in the config; `name@1.2.3` installs 1.2.3. Entries for the same package are de-duplicated (first wins). |
| `modules install --latest` | Installs the latest version compatible with this Node, **ignoring pins for that run only**; the config is not rewritten. `--latest` together with an explicit `name@version` is an error. |
| `modules update` | Exact pins (`name@1.2.3`) are skipped (`pinned at 1.2.3 (skipping)`). Range/tag entries move to the newest version matching them. Unpinned entries go to the latest Node-compatible version. The config is never rewritten. |
| `modules setup` | Idempotent "make it right" command (use `--global --yes` in CI/images). Adds every built-in to the config and (re)installs one when it is missing, older than the latest Node-compatible release (unpinned), not the pinned version, or missing/mismatched in `modules.lock.json`; it also removes a stale nested `@tyvm/knowhow` copy left by old installs. A built-in already in the config (pinned or not) keeps its spec and is not duplicated; a pinned built-in installs the pinned version. `--no-upgrade` only installs missing/unlocked modules; `--allow-scripts` reinstalls to re-run native builds. |
| `modules trust <name>` | Works on the package name (a `@version` suffix is ignored). |

At start-up the loader resolves a pinned entry by its package **name**. If the installed version differs from an
exact pin it prints a one-time warning (run `knowhow modules install` to fix); the version/integrity lock
(`modules.lock.json`) still decides whether the installed package may load. A module configured both globally and
locally (pinned or not) is loaded once, from the global entry.
