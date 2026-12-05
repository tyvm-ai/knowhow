import { SecretsService } from "./SecretsService";

export type RemoteSecretScope = "org" | "user";

export interface RemoteSecretSummary {
  id: string;
  name: string;
  createdAt?: string;
}

/** Minimal remote secrets API (Knowhow backend `/api/secrets/{org|user}`). */
export interface RemoteSecretsApi {
  list(scope: RemoteSecretScope): Promise<RemoteSecretSummary[]>;
  create(scope: RemoteSecretScope, name: string, value: string): Promise<{ id?: string }>;
  update(scope: RemoteSecretScope, id: string, value: string): Promise<void>;
}

export class RemoteSecretExistsError extends Error {
  constructor(public remoteName: string, public scope: RemoteSecretScope) {
    super(`Remote ${scope} secret '${remoteName}' already exists — re-run with --force to overwrite it`);
    this.name = "RemoteSecretExistsError";
  }
}

/** Default remote name for a reference: the last path segment (`vault://ai/OPENAI_API_KEY` → `OPENAI_API_KEY`). */
export function defaultRemoteName(ref: string) {
  const path = ref.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  const last = path.split("/").filter(Boolean).pop() || path;
  return last;
}

/**
 * Push a locally resolvable secret to the remote vault.
 * Refuses to overwrite an existing remote secret unless `force` is set.
 * The value is only held in memory and is never logged.
 */
export async function pushSecret(params: {
  secrets: SecretsService;
  api: RemoteSecretsApi;
  ref: string;
  name?: string;
  force?: boolean;
  scope?: RemoteSecretScope;
}): Promise<{ action: "created" | "updated"; name: string; scope: RemoteSecretScope; id?: string }> {
  const scope = params.scope || "org";
  const ref = params.secrets.isRef(params.ref) ? params.ref : `vault://${params.ref}`;
  const name = params.name || defaultRemoteName(ref);
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error(`Invalid remote secret name '${name}' (use letters, digits, _ . -)`);
  }
  const value = await params.secrets.resolve(ref, { reason: `push to remote ${scope} secret '${name}'` });
  if (!value) throw new Error(`Secret ${ref} is empty`);
  const existing = (await params.api.list(scope)).find((s) => s.name === name);
  if (existing) {
    if (!params.force) throw new RemoteSecretExistsError(name, scope);
    await params.api.update(scope, existing.id, value);
    return { action: "updated", name, scope, id: existing.id };
  }
  const created = await params.api.create(scope, name, value);
  return { action: "created", name, scope, id: created?.id };
}
