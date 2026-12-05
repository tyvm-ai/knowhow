import { MacKeychainBackend } from "./macos";
import { SecretToolBackend } from "./linux";
import { WindowsCredentialBackend } from "./windows";
import { KeychainBackend } from "./types";

export * from "./types";
export { MacKeychainBackend, SecretToolBackend, WindowsCredentialBackend };

/** The OS keychain backend for this platform, or undefined if none is usable. */
export function detectBackend(): KeychainBackend | undefined {
  return [new MacKeychainBackend(), new WindowsCredentialBackend(), new SecretToolBackend()].find((b) =>
    b.isAvailable()
  );
}
