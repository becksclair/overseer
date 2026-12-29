import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  PHONE_LINE_PASSPHRASE_MAX_LENGTH,
  PHONE_LINE_PASSPHRASE_MIN_LENGTH,
} from "@overseer/protocol";
import {
  type PassphraseSpelling,
  type TextSpan,
  passphraseFinder,
  replaceSpans,
  spokenWords,
  usableSpellings,
} from "./passphrase-spellings.ts";
import { registerRuntimePassphrase } from "./diagnostic-sanitize.ts";

export const PHONE_LINE_PASSPHRASE_KEY_FILE = "phone-line-passphrase.key" as const;
export const PHONE_LINE_PASSPHRASE_ENC_FILE = "phone-line-passphrase.enc" as const;
export const REDACTED_PASSPHRASE_TOKEN = "[REDACTED_PASSPHRASE]" as const;

const ENVELOPE_VERSION = 1 as const;
const ENVELOPE_ALG = "aes-256-gcm" as const;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_SPOKEN_UTTERANCE_CHARS = 8_192;
/** How long the stored passphrase may take to be read. Later checks wait for the one before. */
const READ_LIMIT_MS = 10_000;
/** How long a check may take with that wait, which can also be for a new passphrase to be saved. */
const CHECK_LIMIT_MS = 30_000;
/** Raise it to have the spellings of a passphrase that is already saved written again. */
const SPELLINGS_VERSION = 1;
/** After a failure. Each further one doubles it. */
const SPELLINGS_RETRY_MS = 60_000;
const SPELLINGS_MAX_RETRY_MS = 60 * 60_000;
const ENVELOPE_AAD = Buffer.from("overseer:phone-line-passphrase:v1", "utf8");

type EncryptedPassphraseEnvelope = {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ct: string;
};

/** What is encrypted. Releases before the spellings read the passphrase and pass over the rest. */
type StoredPassphrase = {
  passphrase: string;
  spellings?: { v: number; parts: PassphraseSpelling[] };
};

/** Writes down how a call's transcript can spell a passphrase. */
export type PassphraseSpeller = (
  passphrase: string,
  signal: AbortSignal,
) => Promise<PassphraseSpelling[]>;

/** Normalizes spoken or transcribed text into lowercase diacritic-free alphanumeric tokens. */
export function normalizeSpokenTokens(input: string): string[] {
  return spokenWords(input).map(({ word }) => word);
}

/** Validates and returns a trimmed passphrase suitable for spoken verification and scrubbing. */
export function validatePhoneLinePassphrase(passphrase: string): string {
  if (typeof passphrase !== "string") throw new Error("Passphrase must be a string");
  const trimmed = passphrase.trim();
  if (
    trimmed.length < PHONE_LINE_PASSPHRASE_MIN_LENGTH ||
    trimmed.length > PHONE_LINE_PASSPHRASE_MAX_LENGTH
  ) {
    throw new Error(
      `Passphrase must be between ${PHONE_LINE_PASSPHRASE_MIN_LENGTH} and ${PHONE_LINE_PASSPHRASE_MAX_LENGTH} characters`,
    );
  }
  if (trimmed.includes("\0")) throw new Error("Passphrase must not contain NUL bytes");
  const normalizedLength = normalizeSpokenTokens(trimmed).join("").length;
  if (normalizedLength < PHONE_LINE_PASSPHRASE_MIN_LENGTH) {
    throw new Error(
      `Passphrase must contain at least ${PHONE_LINE_PASSPHRASE_MIN_LENGTH} letters or numbers`,
    );
  }
  return trimmed;
}

async function atomicWriteFile0600(targetPath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, data, { mode: 0o600, flag: "wx" });
    await chmod(tempPath, 0o600);
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** What `work` gives, or an error that says `late` if it takes longer. */
async function within<T>(limitMs: number, work: Promise<T>, late: string): Promise<T> {
  const limit = Promise.withResolvers<never>();
  const timer = setTimeout(() => limit.reject(new Error(late)), limitMs);
  try {
    return await Promise.race([work, limit.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function ensureMode0600(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile()) {
    throw new Error("Phone line passphrase store path must be a regular file");
  }
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o600);
}

/**
 * Encrypted-at-rest storage for the Phone Line spoken owner passphrase.
 *
 * The passphrase is NEVER stored in SQLite, settings snapshots, logs, or transcripts. It is
 * encrypted with AES-256-GCM into a 0600 file (`phone-line-passphrase.enc`) using a dedicated
 * 32-byte 0600 daemon key file (`phone-line-passphrase.key`) in `stateDirectory`.
 */
export class PhoneLinePassphraseStore {
  readonly keyPath: string;
  readonly encryptedPath: string;
  #chain: Promise<unknown> = Promise.resolve();
  /** Tells `keepSpellings` of a new passphrase. */
  #saved: () => void = () => {};
  /** Whether the diagnostics have been told, and have to hear of spellings written later. */
  #wasSaid = false;

  constructor(
    readonly stateDirectory: string,
    private readonly read: (path: string) => Promise<Buffer> = readFile,
  ) {
    this.keyPath = join(stateDirectory, PHONE_LINE_PASSPHRASE_KEY_FILE);
    this.encryptedPath = join(stateDirectory, PHONE_LINE_PASSPHRASE_ENC_FILE);
  }

  setPassphrase(passphrase: string): Promise<void> {
    const trimmed = validatePhoneLinePassphrase(passphrase);
    return this.#serial(async () => {
      await this.#write({ passphrase: trimmed });
      this.#saved();
    });
  }

  /**
   * Has `write` spell out the saved passphrase, now and after every save, until `signal` aborts.
   * Nothing waits for it: until it is done, and while it fails, only joined and split words are
   * matched besides the passphrase as it was saved.
   */
  async keepSpellings(
    write: PassphraseSpeller,
    { signal, onError }: { signal: AbortSignal; onError: (error: unknown) => void },
  ): Promise<void> {
    signal.addEventListener("abort", () => this.#saved(), { once: true });
    for (let retryMs = SPELLINGS_RETRY_MS; !signal.aborted;) {
      // Ends with the next save, retry or shutdown. A save also gives up the request for the last one.
      const turn = new AbortController();
      const ended = new Promise((resolve) =>
        turn.signal.addEventListener("abort", resolve, { once: true }),
      );
      this.#saved = () => turn.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await this.#addSpellings(write, turn.signal);
        retryMs = SPELLINGS_RETRY_MS;
      } catch (error) {
        if (!turn.signal.aborted) {
          onError(error);
          timer = setTimeout(this.#saved, retryMs);
          retryMs = Math.min(2 * retryMs, SPELLINGS_MAX_RETRY_MS);
        }
      }
      await ended;
      clearTimeout(timer);
    }
  }

  clearPassphrase(): Promise<void> {
    return this.#serial(async () => {
      await rm(this.encryptedPath, { force: true });
    });
  }

  hasPassphrase(): Promise<boolean> {
    return this.#check(async () => (await this.#readDecrypted()) !== null);
  }

  verifySpokenUtterance(utterance: string): Promise<boolean> {
    return this.#check(async () => {
      if (typeof utterance !== "string" || utterance.length > MAX_SPOKEN_UTTERANCE_CHARS) {
        return false;
      }
      return (await this.#find(utterance)).length > 0;
    });
  }

  scrubPassphrase(text: string): Promise<string> {
    return this.#check(async () => {
      if (!text) return text;
      return replaceSpans(text, await this.#find(text), REDACTED_PASSPHRASE_TOKEN);
    });
  }

  /** Where the text says the stored passphrase, in any spelling that opens the line. */
  async #find(text: string): Promise<TextSpan[]> {
    const stored = await this.#readDecrypted();
    if (!stored) return [];
    const spans = passphraseFinder(stored.passphrase, stored.spellings?.parts)(text);
    // From here on the diagnostics find it as well, however it is said the next time.
    if (spans.length) this.#keepFromDiagnostics(stored);
    return spans;
  }

  #keepFromDiagnostics({ passphrase, spellings }: StoredPassphrase): void {
    this.#wasSaid = true;
    registerRuntimePassphrase(passphrase, spellings?.parts);
  }

  async #addSpellings(write: PassphraseSpeller, signal: AbortSignal): Promise<void> {
    const stored = await this.#check(() => this.#readDecrypted());
    if (!stored || stored.spellings?.v === SPELLINGS_VERSION) return;
    const { passphrase } = stored;
    const parts = usableSpellings(passphrase, await write(passphrase, signal));
    await this.#serial(async () => {
      // The owner can have saved another one, or none, while these were written.
      if (signal.aborted || (await this.#readDecrypted())?.passphrase !== passphrase) return;
      const spelled = { passphrase, spellings: { v: SPELLINGS_VERSION, parts } };
      await this.#write(spelled);
      if (this.#wasSaid) this.#keepFromDiagnostics(spelled);
    });
  }

  async #write(stored: StoredPassphrase): Promise<void> {
    const key = await this.#loadOrCreateKey();
    const plaintext = Buffer.from(JSON.stringify(stored), "utf8");
    try {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ENVELOPE_ALG, key, iv);
      cipher.setAAD(ENVELOPE_AAD);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      const envelope: EncryptedPassphraseEnvelope = {
        v: ENVELOPE_VERSION,
        alg: ENVELOPE_ALG,
        iv: iv.toString("base64"),
        tag: tag.toString("base64"),
        ct: ciphertext.toString("base64"),
      };
      await atomicWriteFile0600(this.encryptedPath, `${JSON.stringify(envelope)}\n`);
    } finally {
      plaintext.fill(0);
      key.fill(0);
    }
  }

  async #loadOrCreateKey(): Promise<Buffer> {
    try {
      await ensureMode0600(this.keyPath);
      const existing = await this.read(this.keyPath);
      if (existing.byteLength !== KEY_BYTES) {
        throw new Error("Phone line passphrase key file has invalid length");
      }
      return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const key = randomBytes(KEY_BYTES);
    await atomicWriteFile0600(this.keyPath, key);
    return key;
  }

  /** The stored passphrase. A read that never ends fails, so that later checks still get theirs. */
  #readDecrypted(): Promise<StoredPassphrase | null> {
    return within(
      READ_LIMIT_MS,
      this.#decrypt(),
      "The phone line passphrase could not be read in time",
    );
  }

  async #decrypt(): Promise<StoredPassphrase | null> {
    let raw: string;
    try {
      await ensureMode0600(this.encryptedPath);
      raw = (await this.read(this.encryptedPath)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<EncryptedPassphraseEnvelope>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.v !== ENVELOPE_VERSION ||
      parsed.alg !== ENVELOPE_ALG ||
      typeof parsed.iv !== "string" ||
      typeof parsed.tag !== "string" ||
      typeof parsed.ct !== "string"
    ) {
      throw new Error("Invalid encrypted phone line passphrase envelope");
    }
    const iv = Buffer.from(parsed.iv, "base64");
    const tag = Buffer.from(parsed.tag, "base64");
    const ct = Buffer.from(parsed.ct, "base64");
    if (iv.byteLength !== IV_BYTES || tag.byteLength !== AUTH_TAG_BYTES) {
      throw new Error("Invalid encrypted phone line passphrase parameters");
    }
    await ensureMode0600(this.keyPath);
    const key = await this.read(this.keyPath);
    if (key.byteLength !== KEY_BYTES) {
      key.fill(0);
      throw new Error("Phone line passphrase key file has invalid length");
    }
    let decryptedBuffer: Buffer | undefined;
    try {
      const decipher = createDecipheriv(ENVELOPE_ALG, key, iv);
      decipher.setAAD(ENVELOPE_AAD);
      decipher.setAuthTag(tag);
      decryptedBuffer = Buffer.concat([decipher.update(ct), decipher.final()]);
      const payload = JSON.parse(decryptedBuffer.toString("utf8")) as Partial<StoredPassphrase>;
      if (typeof payload?.passphrase !== "string" || !payload.passphrase.trim()) {
        throw new Error("Invalid decrypted phone line passphrase payload");
      }
      return { passphrase: payload.passphrase, spellings: payload.spellings };
    } finally {
      decryptedBuffer?.fill(0);
      key.fill(0);
    }
  }

  /** A save has no limit, since a late one could undo a newer one. Checks do not wait for good. */
  #check<T>(task: () => Promise<T>): Promise<T> {
    return within(
      CHECK_LIMIT_MS,
      this.#serial(task),
      "The phone line passphrase could not be checked in time",
    );
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(task, task);
    this.#chain = next.catch(() => undefined);
    return next;
  }
}
