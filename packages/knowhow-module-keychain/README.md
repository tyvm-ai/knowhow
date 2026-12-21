# @tyvm/knowhow-module-keychain

OS keychain, 1Password and Bitwarden secret references for [knowhow](../knowhow), plus an optional
**keychain-backed vault passphrase**. It has **no runtime npm dependencies**: it shells out to each
platform's own CLI using `child_process.spawn` with no shell, and secret values only ever travel over
stdin/stdout, never argv.

| Scheme | Backend | Registered when |
| --- | --- | --- |
| `keychain://service/account` (alias `keyring://`) | macOS `security`, Linux `secret-tool` (libsecret: GNOME Keyring/KWallet), Windows PowerShell `PasswordVault` | a backend is available |
| `op://vault/item[/section]/field` | 1Password CLI `op read` | `op` is on `PATH` |
| `bw://item[/field]` | Bitwarden CLI `bw get` (needs `BW_SESSION`) | `bw` is on `PATH` |

`keychain://NAME` is short for `keychain://knowhow/NAME`.

## Install

```bash
npm i -g @tyvm/knowhow-module-keychain   # or add it to the project
```

```jsonc
// .knowhow/knowhow.json (or the global config)
{ "modules": ["@tyvm/knowhow-module-keychain"] }
```

## Use references anywhere knowhow resolves secrets

```jsonc
{
  "modelProviders": [
    { "provider": "openai", "apiKey": "keychain://knowhow/OPENAI_API_KEY" }
  ],
  "mcps": [
    { "name": "github", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "op://Dev/GitHub/token" } }
  ]
}
```

```bash
knowhow secrets set keychain://knowhow/OPENAI_API_KEY   # hidden prompt or stdin
knowhow secrets rm  keychain://knowhow/OPENAI_API_KEY
knowhow env run ai -- node app.js                       # vault groups (unchanged)
```

## Vault passphrase in the keychain

The knowhow vault (`vault://group/NAME`) is encrypted with a passphrase per group. Normally you type
it once per session (or set `KNOWHOW_VAULT_PASSPHRASE`). With this module you can store a group's
passphrase in the OS keychain instead:

```bash
knowhow secrets keychain enable ai     # verifies the passphrase, stores it as knowhow-vault/ai
knowhow secrets keychain status
knowhow secrets keychain disable ai    # deletes it from the keychain
```

The vault still decides how a group gets unlocked:

1. key already in memory (this process)
2. session cache (`unlock: "session"` groups, `KNOWHOW_SECRETS_SESSION`)
3. **a registered passphrase source, but only if the group opted in** (`groups.json` →
   `"passphraseSource": "keychain"`). If the stored passphrase is wrong or missing it warns and falls through.
4. `KNOWHOW_VAULT_PASSPHRASE`, then a hidden TTY prompt

Without this module, or on a machine with no keychain, an opted-in group simply prompts as before.
The vault files are unchanged, so it works with or without the keychain. `knowhow secrets rekey <group>`
updates the keychain copy automatically. Imported bundles never carry the opt-in over.

Security note: anything that can read your login keychain item (normally only after OS approval
on macOS) can then decrypt that group. Keep `unlock: "always"` groups on prompt-only if that matters.

## Vault passphrase in 1Password

If the `op` CLI is on PATH, the module also registers a `1password` passphrase source. Like the keychain,
it is opted into **per group**. There is no top-level setting.

```bash
knowhow secrets 1password enable ai                                   # item "knowhow-vault-ai", field "password"
knowhow secrets 1password enable knowhow --ref op://Private/knowhow-vault/password   # an item you manage
knowhow secrets 1password status
knowhow secrets 1password disable ai   # archives knowhow-vault-ai; a --ref item is never deleted
```

For the login group, `knowhow login --vault 1password` (or `--vault keychain`) does the same before signing in.

That writes the opt-in into `~/.knowhow/secrets/groups.json`:

```json
{
  "groups": {
    "ai":      { "unlock": "session", "passphraseSource": "1password" },
    "knowhow": { "unlock": "session", "passphraseSource": "1password",
                 "passphraseRef": "op://Private/knowhow-vault/password" }
  }
}
```

- No `passphraseRef`: the passphrase is in an item titled `knowhow-vault-<group>`, field `password`. It is
  looked up in every vault you can access, and `enable` creates it in your default vault, or in
  `$KNOWHOW_OP_VAULT` if that is set.
- With `passphraseRef` (`op://vault/item/field` or `op://vault/item/section/field`): the passphrase is read
  with `op read`. If that field already holds the right passphrase, `enable` just records the opt-in without
  prompting or writing. Otherwise it prompts, verifies the passphrase, and writes it into that field (the
  item must already exist).
- `rekey` updates the 1Password copy. A wrong or missing value warns and falls back to the prompt.
- `op` has to be signed in: either the 1Password desktop app CLI integration (Touch ID) or
  `OP_SERVICE_ACCOUNT_TOKEN`. The passphrase is never passed on argv; writes go through a 0600 temp
  template file that is deleted right away.

Security note: anyone who can read that 1Password item can decrypt the group.

## Programmatic use

```ts
import { KeychainProvider, KeychainPassphraseSource, registerWithSecrets } from "@tyvm/knowhow-module-keychain";
registerWithSecrets(services().Secrets);
```
