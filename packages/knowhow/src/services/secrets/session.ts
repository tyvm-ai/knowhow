import crypto from "crypto";
import fs from "fs";
import path from "path";

/**
 * Cross-process session cache for unlocked vault groups.
 *
 * The handle `KNOWHOW_SECRETS_SESSION=<id>.<token>` is inherited by child
 * processes (e.g. sub-agents started by the Developer agent). The session file
 * `<dir>/sessions/<id>.json` holds per-group derived keys encrypted with the
 * token, so neither the env handle nor the file is useful alone.
 * Only groups with `unlock: "session"` are ever cached.
 */
export const SESSION_ENV = "KNOWHOW_SECRETS_SESSION";
const DEFAULT_TTL_SECONDS = 8 * 60 * 60;

interface SessionFile {
  expires: number;
  keys: Record<string, { iv: string; tag: string; data: string }>;
}

export class SecretsSession {
  constructor(private dir: string) {}

  private parse(handle?: string) {
    const match = /^([a-f0-9]{16})\.([a-f0-9]{64})$/.exec(handle || "");
    if (!match) return undefined;
    return { id: match[1], token: Buffer.from(match[2], "hex") };
  }

  private file(id: string) {
    return path.join(this.dir, "sessions", `${id}.json`);
  }

  private read(id: string): SessionFile | undefined {
    try {
      const data = JSON.parse(fs.readFileSync(this.file(id), "utf8")) as SessionFile;
      if (data.expires < Date.now()) {
        fs.rmSync(this.file(id), { force: true });
        return undefined;
      }
      return data;
    } catch {
      return undefined;
    }
  }

  /** Get a cached derived key for a group, if the current session has one. */
  getKey(group: string, handle = process.env[SESSION_ENV]): Buffer | undefined {
    const parsed = this.parse(handle);
    if (!parsed) return undefined;
    const entry = this.read(parsed.id)?.keys[group];
    if (!entry) return undefined;
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", parsed.token, Buffer.from(entry.iv, "base64"));
      d.setAuthTag(Buffer.from(entry.tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(entry.data, "base64")), d.final()]);
    } catch {
      return undefined;
    }
  }

  /**
   * Cache a group key. Creates a session (and sets process.env handle so
   * children inherit it) when none is active. Returns the handle.
   */
  putKey(group: string, key: Buffer, ttlSeconds?: number): string {
    let handle = process.env[SESSION_ENV];
    let parsed = this.parse(handle);
    let data = parsed ? this.read(parsed.id) : undefined;
    if (!parsed || !data) {
      const id = crypto.randomBytes(8).toString("hex");
      const token = crypto.randomBytes(32);
      handle = `${id}.${token.toString("hex")}`;
      parsed = { id, token };
      const ttl = ttlSeconds || Number(process.env.KNOWHOW_SECRETS_SESSION_TTL) || DEFAULT_TTL_SECONDS;
      data = { expires: Date.now() + ttl * 1000, keys: {} };
      process.env[SESSION_ENV] = handle;
    }
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", parsed.token, iv);
    const enc = Buffer.concat([c.update(key), c.final()]);
    data.keys[group] = {
      iv: iv.toString("base64"),
      tag: c.getAuthTag().toString("base64"),
      data: enc.toString("base64"),
    };
    fs.mkdirSync(path.dirname(this.file(parsed.id)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(parsed.id), JSON.stringify(data), { mode: 0o600 });
    return handle!;
  }

  /** Destroy the current session (lock). */
  clear(handle = process.env[SESSION_ENV]) {
    const parsed = this.parse(handle);
    if (parsed) fs.rmSync(this.file(parsed.id), { force: true });
    if (handle === process.env[SESSION_ENV]) delete process.env[SESSION_ENV];
  }
}
