import crypto from "crypto";

/** Encrypted envelope (all binary fields base64). scrypt KDF + AES-256-GCM. */
export interface Envelope {
  v: 1;
  kdf: "scrypt";
  salt: string;
  N: number;
  r: number;
  p: number;
  iv: string;
  tag: string;
  data: string;
}

export const KDF_PARAMS = { N: 1 << 15, r: 8, p: 1 };

export function deriveKey(
  passphrase: string,
  salt: Buffer,
  params = KDF_PARAMS
): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: 256 * params.N * params.r,
  });
}

export function encryptWithKey(
  key: Buffer,
  salt: Buffer,
  plaintext: string,
  params = KDF_PARAMS
): Envelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    v: 1,
    kdf: "scrypt",
    salt: salt.toString("base64"),
    ...params,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

/** Throws "Wrong passphrase or corrupted data" when authentication fails. */
export function decryptWithKey(key: Buffer, env: Envelope): string {
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(env.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(env.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(env.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Wrong passphrase or corrupted data");
  }
}

export function encrypt(passphrase: string, plaintext: string): Envelope {
  const salt = crypto.randomBytes(16);
  return encryptWithKey(deriveKey(passphrase, salt), salt, plaintext);
}

export function keyForEnvelope(passphrase: string, env: Envelope): Buffer {
  return deriveKey(passphrase, Buffer.from(env.salt, "base64"), env);
}

export function decrypt(passphrase: string, env: Envelope): string {
  return decryptWithKey(keyForEnvelope(passphrase, env), env);
}
