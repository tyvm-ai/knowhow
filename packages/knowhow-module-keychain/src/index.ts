import { addKeychainCommands } from "./commands";
import {
  BitwardenProvider,
  KeychainPassphraseSource,
  KeychainProvider,
  OnePasswordPassphraseSource,
  OnePasswordProvider,
} from "./providers";
import { SecretsLike } from "./types";

export * from "./providers";
export * from "./backends";
export * from "./types";
export { addKeychainCommands };

let secretsRef: SecretsLike | undefined;
let keychainProvider: KeychainProvider | undefined;
const getKeychain = () => (keychainProvider ||= new KeychainProvider());

/** Register keychain://, op://, bw:// providers and the keychain / 1password passphrase sources. Idempotent. */
export function registerWithSecrets(secrets: SecretsLike | undefined) {
  if (!secrets) return;
  secretsRef = secrets;
  const keychain = getKeychain();
  if (keychain.isAvailable() && !secrets.getProvider("keychain")) secrets.register(keychain);
  if (secrets.registerPassphraseSource && !secrets.vault?.getPassphraseSource?.("keychain") && keychain.isAvailable()) {
    secrets.registerPassphraseSource(new KeychainPassphraseSource());
  }
  if (secrets.registerPassphraseSource && !secrets.vault?.getPassphraseSource?.("1password")) {
    const opSource = new OnePasswordPassphraseSource();
    if (opSource.isAvailable()) secrets.registerPassphraseSource(opSource);
  }
  if (!secrets.getProvider("op")) {
    const op = new OnePasswordProvider();
    if (op.isAvailable()) secrets.register(op);
  }
  if (!secrets.getProvider("bw")) {
    const bw = new BitwardenProvider();
    if (bw.isAvailable()) secrets.register(bw);
  }
}

function setup(context: any) {
  registerWithSecrets(context?.Secrets);
  if (context?.Program) addKeychainCommands(context.Program, () => secretsRef, getKeychain);
}

/** Knowhow module (structurally a `KnowhowModule`; no runtime import of @tyvm/knowhow). */
const keychainModule = {
  // register() runs early (CLI command setup and the pre-pass before MCP /
  // model-provider secret resolution), so providers exist before refs resolve.
  register: async ({ context }: { context: any }) => setup(context),
  init: async ({ context }: { context: any }) => setup(context),
  tools: [],
  agents: [],
  plugins: [],
  clients: [],
  commands: [],
};

export default keychainModule;
