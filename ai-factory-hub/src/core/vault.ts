import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { HubError } from "./errors.ts";

const EnvelopeSchema = z.strictObject({ iv: z.string(), tag: z.string(), data: z.string() });
const SecretsSchema = z.record(z.string(), z.string());
const NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
/** Redacting very short values would mangle ordinary text, so secrets must be at least this long. */
const MIN_SECRET_LENGTH = 8;

/** AES-256-GCM encrypted key store. Agents only ever see vault:// references. */
export class Vault {
  private readonly path: string;
  private readonly key: Buffer;

  constructor(path: string, keyHex: string) {
    this.path = path;
    this.key = Buffer.from(keyHex, "hex");
    this.read(); // a wrong key must stop startup, not the first run
  }

  names(): string[] {
    return Object.keys(this.read()).sort();
  }

  has(ref: string): boolean {
    return Object.hasOwn(this.read(), nameOf(ref));
  }

  resolve(ref: string): string {
    const value = this.read()[nameOf(ref)];
    if (value === undefined) throw new Error(`Secret ${ref} is not in the vault`);
    return value;
  }

  set(name: string, value: string): void {
    if (!NAME_PATTERN.test(name)) throw new HubError(400, "Secret names must be UPPER_SNAKE_CASE");
    if (value.length < MIN_SECRET_LENGTH) throw new HubError(400, `Secrets need at least ${MIN_SECRET_LENGTH} characters`);
    this.write({ ...this.read(), [name]: value });
  }

  /** Name of the first secret whose value appears in the text, or null. */
  findLeak(text: string): string | null {
    const hit = Object.entries(this.read()).find(([, value]) => text.includes(value) || text.includes(jsonEscaped(value)));
    return hit === undefined ? null : hit[0];
  }

  redact(text: string): string {
    return Object.entries(this.read()).reduce(
      (out, [name, value]) => out.replaceAll(value, `[vault://${name}]`).replaceAll(jsonEscaped(value), `[vault://${name}]`),
      text,
    );
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    const envelope = EnvelopeSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(envelope.iv, "base64"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
    return SecretsSchema.parse(JSON.parse(plain.toString("utf8")));
  }

  private write(secrets: Record<string, string>): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
    const envelope = { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(envelope), { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
  }
}

function nameOf(ref: string): string {
  return ref.replace(/^vault:\/\//, "");
}

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}
