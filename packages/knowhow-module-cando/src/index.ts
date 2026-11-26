import type {
  KnowhowModule,
  InitParams,
  ModuleTool,
} from "@tyvm/knowhow/ts_build/src/services/modules/types";
import { registerCandoCli } from "./cli";
import { genericDefinitions, poeDefinitions } from "./definitions";
import * as generic from "./tools";
import * as poe from "./poeTools";
import { getSettings, setConfig } from "./settings";
import "./daemons"; // wires autoStart

export * from "./settings";
export * from "./client";
export * from "./daemons";
export * from "./tools";
export * from "./poeTools";
export { genericDefinitions, poeDefinitions } from "./definitions";

const toTools = (defs: typeof genericDefinitions, impl: Record<string, any>): ModuleTool[] =>
  defs.map((definition) => ({
    name: definition.function.name,
    handler: impl[definition.function.name],
    definition,
  }));

/** Generic tools: candoGet, candoHistory, candoSearch, candoPublish, candoStatus. */
export const genericTools: ModuleTool[] = toTools(genericDefinitions, generic);
/** PoE tool group: candoPoePriceCheck, candoPoeBid*, ... (enable with enableTools("candoPoe*")). */
export const poeTools: ModuleTool[] = toTools(poeDefinitions, poe);

// `tools` is read by the module loader after init(); init() drops the PoE group when
// config.cando.poeTools === false. All tools share the `cando` prefix: enableTools("cando*").
const tools: ModuleTool[] = [...genericTools, ...poeTools];

const candoModule: KnowhowModule = {
  async register(params: InitParams) {
    setConfig(params.config);
    if (params.context?.Program) registerCandoCli(params.context.Program as any);
  },
  async init(params: InitParams) {
    setConfig(params.config);
    if (!getSettings().poeTools) {
      for (let i = tools.length - 1; i >= 0; i--) {
        if (poeTools.includes(tools[i])) tools.splice(i, 1);
      }
    }
  },
  tools,
  agents: [],
  plugins: [],
  clients: [],
  commands: [],
};

export default candoModule;
