import * as path from "path";
import * as os from "os";
import * as Module from "module";

import { getConfig, getGlobalConfig } from "../../config";
import { KnowhowModule, ModuleContext } from "./types";
import { services } from "../";
import { toUniqueArray } from "../../utils";
import {
  classifyModuleSpec,
  dedupeModuleSpecsByName,
  isNpmModuleSpec,
  moduleSpecName,
  validateModuleSpec,
} from "./npmSpec";
import { isStrictModuleLock, readInstalledModuleInfo, recordModuleLock, verifyModuleLock } from "./moduleLock";
import { verifyFirstPartyIntegrity } from "./firstParty";

/**
 * Module resolution search paths.
 *
 * A module's resolution order depends on WHICH config declared it:
 *
 * - Modules declared in the GLOBAL config should resolve against the global
 *   install's node_modules (~/.knowhow/node_modules) — i.e. what's installed
 *   alongside the global config. We still fall back to cwd paths as a last
 *   resort so a globally-declared module can still be found if it only exists
 *   locally.
 *
 * - Modules declared in the LOCAL config should resolve against the local
 *   project first (cwd/.knowhow/node_modules), then the global config's
 *   node_modules (~/.knowhow/node_modules), then cwd/node_modules.
 */
function localResolvePaths(): string[] {
  return [
    path.join(process.cwd(), ".knowhow", "node_modules"),
    path.join(os.homedir(), ".knowhow", "node_modules"),
    path.join(process.cwd(), "node_modules"),
  ];
}

function globalResolvePaths(): string[] {
  return [
    path.join(os.homedir(), ".knowhow", "node_modules"),
    path.join(process.cwd(), ".knowhow", "node_modules"),
    path.join(process.cwd(), "node_modules"),
  ];
}

const warnedPins = new Set<string>();

/**
 * Non-fatal: when the config pins an EXACT version ("name@1.2.3") and the installed package is a different version,
 * say so once per process. (Ranges/tags are not compared: that would need a semver implementation; `npm install`
 * already resolved them.) The lock check still decides whether the installed package may load.
 */
function warnIfPinnedVersionDiffers(spec: string, knowhowDir: string | undefined, name: string | undefined): void {
  if (!knowhowDir || !name || !isNpmModuleSpec(spec)) return;
  const pin = classifyModuleSpec(spec);
  if (pin.kind !== "exact" || warnedPins.has(spec)) return;
  const installed = readInstalledModuleInfo(knowhowDir, name)?.version;
  if (installed && installed !== pin.version) {
    warnedPins.add(spec);
    console.warn(
      `⚠️  Module ${spec} is pinned to ${pin.version} in your config but ${installed} is installed. ` +
        `Run "knowhow modules install" to install the pinned version.`
    );
  }
}

export interface LoadModulesOptions {
  /** Only run each module's `register()` phase (see registerModulesFromConfig). */
  registerOnly?: boolean;
}

export class ModulesService {
  private _loadedModules: {
    modulePath: string;
    resolvedPath: string;
    module: KnowhowModule;
    params: any;
  }[] = [];

  async getDefaultContext() {
    return { ...services() };
  }

  async overrideDefaultContext(overrides: Partial<ModuleContext>) {
    const defaultContext = await this.getDefaultContext();
    return { ...defaultContext, ...overrides };
  }

  async loadModulesFrom(
    config: { modules: string[] } & any,
    context?: Partial<ModuleContext>,
    resolvePaths: string[] = localResolvePaths(),
    options: LoadModulesOptions = {}
  ) {
    // If no context provided, fall back to global singletons
    if (!context) {
      context = { ...(await this.getDefaultContext()) };
    }

    // Prepend the global knowhow install's own node_modules to Node's global module
    // search paths so that locally-installed modules (loaded from .knowhow/node_modules)
    // that depend on @tyvm/knowhow resolve to the current global version rather than
    // a stale bundled copy.
    //
    // <pkgRoot> is <...>/node_modules/@tyvm/knowhow (compiled: ts_build/src/services/modules).
    // Modules need BOTH the CLI's own dependencies (<pkgRoot>/node_modules, e.g. @tyvm/knowhow-tunnel)
    // AND the CLI itself (@tyvm/knowhow/sdk), which lives in the node_modules directory that CONTAINS
    // the package (two levels above a scoped package root).
    const pkgRoot = path.join(__dirname, "../../../..");
    const extraGlobalPaths = [path.join(pkgRoot, "node_modules")];
    if (path.basename(path.dirname(pkgRoot)) === "@tyvm") {
      extraGlobalPaths.unshift(path.dirname(path.dirname(pkgRoot)));
    }
    // NOTE: Module.globalPaths is only a COPY of Node's internal lookup list, so mutating it does nothing. NODE_PATH +
    // Module._initPaths() is what actually changes resolution (and child processes inherit it).
    const existingNodePath = (process.env.NODE_PATH ?? "").split(path.delimiter).filter(Boolean);
    const missingNodePath = extraGlobalPaths.filter((p) => !existingNodePath.includes(p));
    if (missingNodePath.length > 0) {
      process.env.NODE_PATH = [...existingNodePath, ...missingNodePath].join(path.delimiter);
      (Module as any)._initPaths?.();
    }

    const allModulePaths = config.modules;

    // `resolvePaths` (passed in by the caller) determines the search-path order.
    // Global-config modules resolve against ~/.knowhow/node_modules first; local-config
    // modules resolve against cwd/.knowhow/node_modules first. See localResolvePaths()
    // and globalResolvePaths() above.

    // Two-phase load:
    //   Phase 1 (register): resolve + require EVERY module and run its optional
    //     `register()`, which may (a) register CLI subcommands on Program and
    //     (b) inject shared services into `context` (e.g. `ComputerUse`) so that
    //     sibling/adapter modules loaded later can consume them.
    //   Phase 2 (init): run every loaded module's `init()`, now that all
    //     services registered during phase 1 are present. This lets, e.g., a
    //     `-nutjs` adapter module register a driver against the base
    //     computer-use service during phase 1, and the base module resolve the
    //     best driver during phase 2.
    const loadedModules: {
      modulePath: string;
      resolvedPath: string;
      module: KnowhowModule;
    }[] = [];

    for (const modulePath of allModulePaths) {
      // SECURITY (CLI-3): bare (npm) module names come from config and are
      // require()d, i.e. executed. Only accept plain registry package names;
      // local modules must be explicit relative ("./x") or absolute paths.
      if (
        !modulePath.startsWith(".") &&
        !path.isAbsolute(modulePath) &&
        !validateModuleSpec(modulePath)
      ) {
        console.warn(
          `⚠️  Skipping module ${JSON.stringify(String(modulePath).slice(0, 80))}: not a valid npm package name or local path.`
        );
        continue;
      }
      // Build an ordered list of candidate resolutions for this module.
      // Relative paths resolve to a single candidate (relative to cwd), while
      // npm package names get one candidate per search path so we can fall
      // back to the global install if a locally-symlinked (e.g. workspace dev)
      // build fails to load (wrong Node ABI, broken build, etc.).
      const candidates: string[] = [];
      // A pinned spec ("name@1.2.3") is what the user configured, but the package is resolved by its NAME:
      // require.resolve("name@1.2.3") can never succeed. The version is enforced at install time (and checked below).
      const requestName = isNpmModuleSpec(modulePath) ? moduleSpecName(modulePath) : modulePath;
      if (modulePath.startsWith(".")) {
        candidates.push(path.resolve(process.cwd(), modulePath));
      } else {
        // For npm package names, resolve against each search path individually
        // (in priority order) so each becomes its own fallback candidate.
        for (const searchPath of resolvePaths) {
          try {
            const resolved = require.resolve(requestName, {
              paths: [searchPath],
            });
            if (!candidates.includes(resolved)) candidates.push(resolved);
          } catch {
            // this search path doesn't have the module — try the next one
          }
        }
        // Finally, normal require resolution as a last resort.
        try {
          const resolved = require.resolve(requestName);
          if (!candidates.includes(resolved)) candidates.push(resolved);
        } catch {
          // ignore — will fall through to the bare name below
        }
        if (candidates.length === 0) candidates.push(requestName);
      }

      // Try each candidate in order. Only if EVERY candidate fails to load do
      // we surface an error — a failure on one candidate (e.g. a stale local
      // workspace build) should silently fall back to the next (e.g. the
      // global install).
      let importedModule: KnowhowModule;
      let loaded = false;
      let selectedResolvedPath = requestName;
      const errors: { candidate: string; error: Error }[] = [];
      let adopt: { knowhowDir: string; name: string; source: "first-load" | "first-party-auto" } | undefined;
      for (const resolvedPath of candidates) {
        try {
          // SECURITY (CLI-3): verify the installed package against the version/integrity
          // recorded by `knowhow modules install|setup|update` BEFORE executing it.
          const verdict = verifyModuleLock(modulePath, resolvedPath);
          if (verdict.status === "mismatch") {
            const globalFlag =
              verdict.knowhowDir === path.join(os.homedir(), ".knowhow") ? " --global" : "";
            throw new Error(
              `refusing to load: ${verdict.reason}. If you changed it on purpose, run "knowhow modules trust ${modulePath}${globalFlag}"; ` +
                `otherwise reinstall it with "knowhow modules install ${modulePath}${globalFlag}".`
            );
          }
          if (verdict.status === "capability-growth") {
            const globalFlag =
              verdict.knowhowDir === path.join(os.homedir(), ".knowhow") ? " --global" : "";
            throw new Error(
              `refusing to load: ${modulePath} ${verdict.reason}. Review the change and run "knowhow modules trust ${modulePath}${globalFlag}" to approve it.`
            );
          }
          if (verdict.status === "unlocked") {
            // security-fixes-5 #14 (one release): a first-party @tyvm module whose installed integrity matches the npm
            // registry is trusted without a prompt. Third-party modules stay strict.
            const firstParty = verifyFirstPartyIntegrity(
              verdict.name!,
              readInstalledModuleInfo(verdict.knowhowDir!, verdict.name!)
            );
            if (firstParty.trusted) {
              adopt = { knowhowDir: verdict.knowhowDir!, name: verdict.name!, source: "first-party-auto" };
              if (!options.registerOnly) {
                console.warn(
                  `ℹ️  Module ${modulePath} is a first-party @tyvm module with no lock entry; its integrity matches the npm registry, so it was trusted automatically (migration, one release only).`
                );
              }
            } else if (isStrictModuleLock()) {
              // sf4: strict by default; the first-load adoption below only runs with KNOWHOW_MODULES_LOCK=warn.
              const why = verdict.name!.startsWith("@tyvm/") ? ` (first-party auto-trust not applied: ${firstParty.reason})` : "";
              throw new Error(
                `refusing to load: no version/integrity lock recorded for ${modulePath}${why}. Run "knowhow modules install ${modulePath}", or review it and run "knowhow modules trust ${modulePath}" (set KNOWHOW_MODULES_LOCK=warn to restore the old lock-on-first-load behaviour).`
              );
            } else {
              if (!options.registerOnly) {
                console.warn(
                  `⚠️  Module ${modulePath} has no recorded version/integrity lock; locking the currently installed version now ` +
                    `(KNOWHOW_MODULES_LOCK=warn is set; unset it to refuse unlocked modules).`
                );
              }
              adopt = { knowhowDir: verdict.knowhowDir!, name: verdict.name!, source: "first-load" };
            }
          }
          if (!options.registerOnly) warnIfPinnedVersionDiffers(modulePath, verdict.knowhowDir, verdict.name);
          const rawModule = require(resolvedPath);
          importedModule = (rawModule.default || rawModule) as KnowhowModule;
          context.Events?.log(
            "ModulesService",
            `🔌 Loading module: ${modulePath} (resolved: ${resolvedPath})`
          );
          // Phase 1: register (optional). Injects services into `context` and
          // registers CLI commands. Must be idempotent (may run in the early
          // Program-only CLI phase AND the full-services phase).
          if (typeof importedModule.register === "function") {
            await importedModule.register({
              config,
              cwd: process.cwd(),
              context: context as ModuleContext,
            });
          }
          selectedResolvedPath = resolvedPath;
          loaded = true;
          if (verdict.status === "verified" && verdict.refresh) {
            // narrowed capabilities / first-seen lockfile hash: refresh the approval (never widens: growth was refused above)
            try {
              recordModuleLock(verdict.knowhowDir!, verdict.name!, "install");
            } catch {
              /* read-only dir: the next start refreshes */
            }
          }
          if (adopt) {
            try {
              recordModuleLock(adopt.knowhowDir, adopt.name, adopt.source);
            } catch {
              // read-only dir etc.: the next start warns again
            }
          }
          break;
        } catch (err: any) {
          errors.push({ candidate: resolvedPath, error: err });
          // try the next candidate
        }
      }

      if (!loaded) {
        // Register-only pre-pass: stay quiet, the full pass reports failures.
        if (options.registerOnly) continue;
        // All candidates failed — report the last (most fully-resolved) error.
        const last = errors[errors.length - 1];
        const detail = last
          ? `${last.error.message}`
          : "no resolvable module found";
        process.stderr.write(
          `\n⚠️  Failed to load module "${modulePath}": ${detail}\n` +
          `   Tried: ${candidates.join(", ") || "(none)"}\n` +
          `   Run "knowhow modules setup --global" or "knowhow modules install ${modulePath} --global" to fix this.\n\n`
        );
        continue;
      }
      loadedModules.push({
        modulePath,
        resolvedPath: selectedResolvedPath,
        module: importedModule,
      });
    }

    if (options.registerOnly) return;

    // Phase 2: init every successfully-loaded module now that all `register`
    // phases have run and injected their services into `context`.
    for (const { modulePath, resolvedPath, module: importedModule } of loadedModules) {
      const initParams = { config, cwd: process.cwd(), context: context as ModuleContext };
      try {
        await importedModule.init({
          config,
          cwd: process.cwd(),
          context: context as ModuleContext,
        });
        context.Events?.log(
          "ModulesService",
          `✅ Module initialized: ${modulePath} (tools: ${importedModule.tools.length}, agents: ${importedModule.agents.length}, plugins: ${importedModule.plugins.length}, clients: ${importedModule.clients.length})`
        );
      } catch (err: any) {
        process.stderr.write(
          `\n⚠️  Failed to init module "${modulePath}": ${err?.message || err}\n\n`
        );
        continue;
      }
      this._loadedModules.push({ modulePath, resolvedPath, module: importedModule, params: initParams });

      context.Extensions?.removeOwner(modulePath);
      for (const extension of importedModule.extensions ?? []) {
        context.Extensions?.register(modulePath, extension);
      }

      // Only register tools/agents/plugins/clients if the relevant services
      // are available in context (they may not be during early CLI command registration)
      if (context.Agents) {
        for (const agent of importedModule.agents) {
          context.Agents.registerAgent(agent);
        }
      }

      if (context.Tools) {
        for (const tool of importedModule.tools) {
          context.Tools.addTool(tool.definition);
          context.Tools.setFunction(
            tool.definition.function.name,
            tool.handler
          );
        }
      }

      if (context.Plugins) {
        for (const plugin of importedModule.plugins) {
          context.Plugins.registerPlugin(
            plugin.name,
            new plugin.plugin(context as any)
          );
        }
      }

      if (context.Clients) {
        for (const client of importedModule.clients) {
          context.Clients.registerClient(client.provider, client.client);
          context.Clients.registerModels(client.provider, client.models);
        }
      }
    }
  }

  /**
   * Call `destroy()` on every successfully-initialized module, in reverse
   * initialization order (last-in, first-out). Errors are caught and logged
   * so one broken module does not prevent others from cleaning up.
   */
  async destroyModules() {
    const toDestroy = [...this._loadedModules].reverse();
    // Clear first so repeated shutdown/reload attempts cannot destroy twice.
    this._loadedModules = [];
    for (const { modulePath, resolvedPath, module: mod, params } of toDestroy) {
      params.context?.Extensions?.removeOwner(modulePath);
      if (typeof mod.destroy === "function") {
        try {
          await mod.destroy(params);
        } catch (err: any) {
          process.stderr.write(
            `\n⚠️  Error in module destroy "${modulePath}": ${err?.message || err}\n\n`
          );
        }
      }
      // Re-require the entry point so source/configuration changes are visible.
      if (require.cache[resolvedPath]) {
        delete require.cache[resolvedPath];
      }
    }
  }

  /**
   * Run only the modules' `register()` phase (no init, no tool/agent/client
   * registration). Used before MCP servers / model providers are connected so
   * modules can register credential providers (keychain://, op://, ...) and
   * vault passphrase sources first. `register()` is idempotent by contract.
   */
  async registerModulesFromConfig(context: Partial<ModuleContext>) {
    try {
      await this.loadModulesFromConfig(context as ModuleContext, { registerOnly: true });
    } catch {
      // Non-fatal: the full load reports module errors.
    }
  }

  async loadModulesFromConfig(context?: ModuleContext, options: LoadModulesOptions = {}) {
    const config = await getConfig();

    const globalConfig = await getGlobalConfig();

    const globalModules = dedupeModuleSpecsByName(toUniqueArray(globalConfig.modules || []));
    const globalNames = new Set(globalModules.map((m) => (isNpmModuleSpec(m) ? moduleSpecName(m) : m)));
    // Local modules already loaded globally shouldn't be loaded again (a module
    // that adds a CLI command would throw "already have command"). De-dupe local
    // against global.
    // (compared by package NAME so a pinned "x@1.0.0" and a plain "x" are the same module).
    const localModules = dedupeModuleSpecsByName(toUniqueArray(config.modules || [])).filter(
      (m) => !globalNames.has(isNpmModuleSpec(m) ? moduleSpecName(m) : m)
    );

    // Load global-config modules resolving against the global install's
    // node_modules (~/.knowhow/node_modules) first.
    // Pass a merged config so that keys defined in the global config (e.g.
    // `tracing`) are visible to globally-declared modules during init().
    // Local config keys take precedence so that local overrides still work.
    if (globalModules.length > 0) {
      await this.loadModulesFrom(
        { ...globalConfig, ...config, modules: globalModules },
        context,
        globalResolvePaths(),
        options
      );
    }

    // Load local-config modules resolving against the local project's
    // node_modules (cwd/.knowhow/node_modules) first.
    if (localModules.length > 0) {
      await this.loadModulesFrom(
        { ...config, modules: localModules },
        context,
        localResolvePaths(),
        options
      );
    }
  }
}
