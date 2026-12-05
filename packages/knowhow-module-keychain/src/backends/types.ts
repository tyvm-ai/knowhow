export interface KeychainBackend {
  name: string;
  isAvailable(): boolean;
  /** Returns undefined when the item does not exist. */
  get(service: string, account: string): Promise<string | undefined>;
  set(service: string, account: string, value: string): Promise<void>;
  /** Returns false when the item did not exist. */
  delete(service: string, account: string): Promise<boolean>;
}

/** Service / account names are passed as argv (or embedded in scripts), so restrict them. */
export function validateName(kind: string, value: string) {
  if (!/^[A-Za-z0-9_.@:+-]{1,200}$/.test(value)) {
    throw new Error(`Invalid keychain ${kind} '${value}' (use letters, digits and _ . @ : + -)`);
  }
}
