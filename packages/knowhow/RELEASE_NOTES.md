# Release notes

## 0.0.178 (next release; previous: 0.0.177)

This release covers the security rounds 4 and 5 CLI changes. Several of them change behaviour, so read **Upgrade steps** first.

### Upgrade steps

1. **Login tokens:** run `knowhow secrets migrate-jwt` to preview, then `knowhow secrets migrate-jwt --apply` (add `--global` for the global config). It moves each `.jwt*` file and `.knowhow/grafana.secret` into the vault and sets `jwtRef` on the remote.
2. **Modules:** after upgrading, third-party modules are refused until you approve them.
   - `knowhow modules install <name>` installs a module and records its lock entry.
   - `knowhow modules trust <name>` approves one you already have, or re-approves one that changed.
   - First-party `@tyvm/*` modules load without a prompt this release (see below). This needs network access to the npm registry.
3. **Self-hosted frontends:** add your frontend origin to `trustedFrontendOrigins` in `~/.knowhow/knowhow.json`.
4. **Scripts using `knowhow hash --run`:** add `--shell` if the command uses `&&`, `||`, `;`, pipes, redirects, `$VAR`, `$()` or backticks.
5. **Remote control:** you will be asked for remote-control consent once more (`CONSENT_VERSION` is now 2).

### Breaking or behaviour changes

- **`knowhow hash --run` is argv-only.** The command is split into arguments and run without a shell. A command that contains shell syntax is rejected with an error that tells you to add `--shell`; `--shell` runs it with `/bin/sh` as before.
  ```
  knowhow hash --name build --input "src/**" --run "npm run build && npm test" --shell
  ```
- **Remote-control consent is asked again.** The consent text is clearer ("agents can read and change files and run programs as your user") and `CONSENT_VERSION` is 2, so everyone is asked once on the next `knowhow worker` start or `knowhow worker --register`. `--sandbox` keeps its automatic consent.
- **The module lock is strict by default.**
  - A module with no lock entry is refused, with the exact `knowhow modules trust <name>` command to run.
  - Set `KNOWHOW_MODULES_LOCK=warn` to get the old behaviour (warn, load, lock on first load).
  - A locked module whose version or integrity changed is refused as before.
- **First-party auto-trust (this release only).** An unlocked `@tyvm/*` module loads without a prompt when the integrity of the installed package equals the integrity npm publishes for that exact version. It is then recorded in the lock with `source: "first-party-auto"`.
  - The check runs `npm view <name>@<version> dist.integrity`. If the registry cannot be reached, or the values differ, the module is refused like any other unlocked module (fail closed).
  - Set `KNOWHOW_FIRST_PARTY_AUTOTRUST=0` to turn it off.
  - It is a one-release aid and will be removed after this release. After that, `knowhow modules install` or `trust` is needed for every module.
  - Third-party modules keep the strict lock.
- **`trustedFrontendOrigins`.** A frontend counts as trusted for login only if its origin is in the `trustedFrontendOrigins` list of the global `~/.knowhow/knowhow.json`.
  - Self-hosted frontends must be listed there.
  - `KNOWHOW_FRONTEND_URL` and the `api.<host>` derivation no longer count as trust.
  - A `trustedFrontendOrigins` entry in the project config is ignored.
  ```json
  { "trustedFrontendOrigins": ["https://knowhow.example.com"] }
  ```
- **MCP `autoConnect` is honoured only for pinned MCPs** (installed with a pinned version and integrity via `knowhow mcp install`).
- **Argv-only command paths.** `lintFile`, `LinterPlugin`, `tmux` and `hash` run programs without a shell. Arguments with spaces or quotes are passed as they are, not re-parsed.

### Modules

- Modules can declare capabilities in `package.json` (`knowhow.capabilities`: `shell`, `network`, `filesOutsideProject`, `secrets`). The lock records them. These are consent and audit, **not a sandbox**: a module still runs in the CLI process with your privileges.
- A module update that adds a capability is refused until `knowhow modules trust <name>`. Narrowing a capability refreshes the lock without a prompt.
- `knowhow modules install` uses `npm ci` when the module ships a lockfile, and records a hash of that lockfile. A changed or lost lockfile is refused on load.
- All first-party `@tyvm/knowhow-module-*` packages that have runtime dependencies ship an `npm-shrinkwrap.json`. It is generated at `npm pack` and `npm publish` time by `scripts/gen-module-shrinkwrap.mjs`, so the published dependency tree is pinned. Packages with no runtime dependencies (cando, keychain, worker-telemetry, worldlines) do not get one. `computer-use` can only be packed once its `@tyvm/knowhow-computer-*`, prolog and worldlines dependencies are published.

### Login tokens and vault

- Login JWTs are stored in the vault as `vault://knowhow/JWT_<HOST>_<ORG>` (API server + org), so projects that share a remote name such as `origin` but use different orgs no longer overwrite each other's token. Every read rejects a token whose org claim is not the project's org. Older `JWT_<REMOTE>` entries are still read, but only when their org matches; run `knowhow secrets migrate-jwt --apply` in each project (or `knowhow login`) to move to the scoped entries.
- New commands:
  - `knowhow secrets migrate-jwt [--apply] [--global]` moves existing token files into the vault.
  - `knowhow auth token` prints the current token for a remote (for scripts).
  - `knowhow auth claims` shows the decoded claims, never the signature.
- `KNOWHOW_JWT` in the environment always wins (sandboxes and cloud workers use it).
- Vault groups are unlocked once at startup (also for `knowhow chat`) instead of at the first secret read.
- The `knowhow` vault group is created on first use with `passphraseSource: keychain` when the keychain module is available. The passphrase you type is stored in the OS keychain so later sessions unlock silently. If the keychain refuses to store it, the group is created without the keychain claim and you keep typing the passphrase.
- `grafana.secret` can be a vault reference (`vault://knowhow/GRAFANA_SECRET`); `migrate-jwt` moves an existing `grafana.secret` file into the vault.
- Sub-agents reuse a fresh process or shared JWT and share in-flight public-key requests. This stops the 429 from the login endpoint when many agents start at once.

### Worker

- **Typed worker tools** (round 4): `kh_media_download`, `kh_media_upload` (argv-only, no shell or curl), `kh_fs_stat` and `kh_fs_read_range` (ranged reads of video files, used for the video preview).
- A one-time warning if your worker config has a legacy `allowedTools` list that names shell tools. It tells you to use `--full-access`; nothing is migrated automatically. The warning prints once (state in `~/.knowhow/worker-warnings.json`).
- `knowhow worker --sandbox` lists the host mounts and secret names it will use before starting.
- **`--sandbox` no longer mounts `~/.knowhow`.** The container gets `<cwd>` at `/workspace` and a **read-only** allow-list of `~/.knowhow` (`knowhow.json`, `package.json`, `package-lock.json`, `modules.lock.json`, `language.json`, `prompts/`, `skills/`, only if present). `keys/`, `keystores/`, `secrets/`, `run/`, `chats/`, `processes/` and `computer-use/` are never mounted, and the container can no longer change the config or modules the host runs. It authenticates with the injected `KNOWHOW_JWT` only; `KNOWHOW_VAULT_PASSPHRASE` is never passed. It also runs with `no-new-privileges` and `--cap-drop ALL` (small add-back list).
- **Module cache volume.** Modules are installed inside the container (`npm ci`, native addons build) into the named volume `knowhow-modules-<key>`. The key hashes `package.json`, `package-lock.json`, `modules.lock.json`, the image id and the CPU arch; a matching stamp skips the install on later starts (`[sandbox] modules: cache hit`). Remove old caches with `docker volume rm $(docker volume ls -q --filter name=knowhow-modules-)`.
- **`worker.secrets`.** `["vault://group/NAME", "env://VAR", {"ref": "...", "env": "NAME"}]` are resolved on the host and passed as container env vars (names logged, values not on argv). See `WORKER.md`.
- **Upgrade:** a legacy `~/.knowhow:/root/.knowhow` entry in `worker.volumes` is ignored with a warning and is no longer written back to `knowhow.json`; delete it. `knowhow.json` is mounted read-only, so config changes made by the worker inside the sandbox are no longer saved to the host.
- The worker registry starts workers with `--accept-remote-control`; consent is collected once at `knowhow worker --register`.
- Healthcheck budget fix.

### History and data purge

- `knowhow history audit --apply` deletes the pushed working sets of the affected tasks through the bulk working-set purge API, with a fallback for older backends. `knowhow history reset --apply` only compacts.
- See `docs/WORKING_SET_RETENTION.md` in knowhow-web for the retention behaviour.

### Notes for module authors

- Add `knowhow.capabilities` to `package.json` and keep it truthful; a lie is not enforced against.
- Publishing a package from this repo needs network access: `prepack` generates the shrinkwrap. Run `node ../../scripts/gen-module-shrinkwrap.mjs` in a package directory to regenerate it by hand.
