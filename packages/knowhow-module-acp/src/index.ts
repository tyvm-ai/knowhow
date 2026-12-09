/**
 * @tyvm/knowhow-module-acp — Agent Client Protocol support for Knowhow.
 *
 *  - `knowhow acp`: serve Knowhow as an ACP agent over stdio (Zed etc.).
 *  - ACP agent runtimes for knowhow.json `agents[]`: "acp" (your own
 *    command), "codex", "claude-code-acp", "gemini".
 *
 * Everything is registered in `register()`: core runs it before parsing the
 * CLI (so the `acp` command exists) and before agents are loaded from config
 * (so ACP runtimes resolve). Both registrations are idempotent because
 * register() can run more than once per process.
 */
import type { KnowhowModule } from "@tyvm/knowhow/sdk";
import { addAcpCommand } from "./command";
import { registerAcpRuntimes } from "./runtimes";

export * from "./jsonRpc";
export * from "./server";
export * from "./AcpAgent";
export * from "./acpMapping";
export * from "./runtimes";
export { addAcpCommand, acpServerToMcpConfig, serveAcp } from "./command";
export type { AcpOptions } from "./command";

const acpModule: KnowhowModule = {
  async register({ context }) {
    registerAcpRuntimes();
    if (context?.Program) addAcpCommand(context.Program);
  },
  async init({ context }) {
    registerAcpRuntimes();
    if (context?.Program) addAcpCommand(context.Program);
  },
  tools: [],
  agents: [],
  plugins: [],
  clients: [],
  commands: [],
};

export default acpModule;
