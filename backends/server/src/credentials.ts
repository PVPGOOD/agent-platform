import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Encryption at rest, not a replacement for OS account security. Back up the key with the DB.
export class CredentialVault {
  private readonly key: Buffer;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
    this.key = readFileSync(path);
    if (this.key.length !== 32) throw new Error("Invalid credential master key");
  }
  encrypt(secret: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
  }
  decrypt(encoded: string): string {
    const value = Buffer.from(encoded, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
  }
}
