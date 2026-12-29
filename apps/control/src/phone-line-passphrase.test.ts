import { afterEach, describe, expect, jest, test } from "bun:test";
import { createDecipheriv } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import {
  PHONE_LINE_PASSPHRASE_ENC_FILE,
  PHONE_LINE_PASSPHRASE_KEY_FILE,
  PhoneLinePassphraseStore,
  type PassphraseSpeller,
  REDACTED_PASSPHRASE_TOKEN,
  normalizeSpokenTokens,
  validatePhoneLinePassphrase,
} from "./phone-line-passphrase.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): { dir: string; store: PhoneLinePassphraseStore } {
  const dir = mkdtempSync(join(tmpdir(), "overseer-phone-line-passphrase-"));
  dirs.push(dir);
  return { dir, store: new PhoneLinePassphraseStore(dir) };
}

function envelopeOf(path: string): { v: number; alg: string; iv: string; tag: string; ct: string } {
  return JSON.parse(readFileSync(path, "utf8")) as {
    v: number;
    alg: string;
    iv: string;
    tag: string;
    ct: string;
  };
}

describe("PhoneLinePassphraseStore encryption at rest", () => {
  test("writes 0600 key and ciphertext files with no plaintext passphrase on disk", async () => {
    const { dir, store } = makeStore();
    const secret = "saffron velvet";
    await store.setPassphrase(secret);

    expect(store.keyPath).toBe(join(dir, PHONE_LINE_PASSPHRASE_KEY_FILE));
    expect(store.encryptedPath).toBe(join(dir, PHONE_LINE_PASSPHRASE_ENC_FILE));
    expect(statSync(store.keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(store.encryptedPath).mode & 0o777).toBe(0o600);

    for (const path of [store.keyPath, store.encryptedPath]) {
      const raw = readFileSync(path);
      expect(raw.includes(Buffer.from(secret, "utf8")), path).toBe(false);
      expect(raw.includes(Buffer.from("saffron", "utf8")), path).toBe(false);
    }

    const envelope = envelopeOf(store.encryptedPath);
    expect(envelope.v).toBe(1);
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(envelope.iv.length).toBeGreaterThan(0);
    expect(envelope.tag.length).toBeGreaterThan(0);
    expect(envelope.ct.length).toBeGreaterThan(0);
    expect(await store.hasPassphrase()).toBe(true);
    expect(await store.verifySpokenUtterance(secret)).toBe(true);
  });

  test("rotating the passphrase produces a fresh IV and ciphertext", async () => {
    const { store } = makeStore();
    await store.setPassphrase("first passphrase");
    const before = envelopeOf(store.encryptedPath);

    await store.setPassphrase("second passphrase");
    const after = envelopeOf(store.encryptedPath);

    expect(after.iv).not.toBe(before.iv);
    expect(after.ct).not.toBe(before.ct);
    expect(after.tag).not.toBe(before.tag);
    expect(await store.verifySpokenUtterance("second passphrase")).toBe(true);
    expect(await store.verifySpokenUtterance("first passphrase")).toBe(false);
  });

  test("tampering with ciphertext or auth tag fails decryption cleanly", async () => {
    const { store } = makeStore();
    await store.setPassphrase("saffron velvet");
    const original = readFileSync(store.encryptedPath, "utf8");
    const envelope = envelopeOf(store.encryptedPath);

    const tamperedCt = Buffer.from(envelope.ct, "base64");
    tamperedCt[0] = (tamperedCt[0] ?? 0) ^ 0xff;
    writeFileSync(
      store.encryptedPath,
      `${JSON.stringify({ ...envelope, ct: tamperedCt.toString("base64") })}\n`,
    );
    await expect(store.hasPassphrase()).rejects.toThrow();
    await expect(store.verifySpokenUtterance("saffron velvet")).rejects.toThrow();

    writeFileSync(store.encryptedPath, original);
    const tamperedTag = Buffer.from(envelope.tag, "base64");
    tamperedTag[0] = (tamperedTag[0] ?? 0) ^ 0xff;
    writeFileSync(
      store.encryptedPath,
      `${JSON.stringify({ ...envelope, tag: tamperedTag.toString("base64") })}\n`,
    );
    await expect(store.hasPassphrase()).rejects.toThrow();
    await expect(store.scrubPassphrase("saffron velvet")).rejects.toThrow();
  });
});

test("a read that never ends fails, and does not hold up the next check", async () => {
  using timers = stoppedClock();
  const { dir, store } = makeStore();
  await store.setPassphrase("saffron velvet");
  let reads = 0;
  const slow = new PhoneLinePassphraseStore(dir, (path) =>
    ++reads === 1 ? new Promise(() => {}) : readFile(path),
  );
  const first = slow.verifySpokenUtterance("saffron velvet");
  const failed = expect(first).rejects.toThrow("could not be read in time");
  const next = slow.verifySpokenUtterance("saffron velvet");
  await timers.until(() => reads === 1);
  await timers.over(failed);
  expect(await next).toBe(true);
});

test("a check does not wait for good behind a save that never ends", async () => {
  using timers = stoppedClock();
  const { dir, store } = makeStore();
  await store.setPassphrase("saffron velvet");
  let isSaving = false;
  const slow = new PhoneLinePassphraseStore(dir, () => ((isSaving = true), new Promise(() => {})));
  void slow.setPassphrase("amber harbour");
  const failed = expect(slow.verifySpokenUtterance("saffron velvet")).rejects.toThrow(
    "could not be checked in time",
  );
  await timers.until(() => isSaving);
  await timers.over(failed);
});

describe("PhoneLinePassphraseStore lifecycle and validation", () => {
  test("hasPassphrase, setPassphrase, and clearPassphrase track encrypted file state", async () => {
    const { store } = makeStore();
    expect(await store.hasPassphrase()).toBe(false);

    await store.setPassphrase("  café mañana  ");
    expect(await store.hasPassphrase()).toBe(true);
    expect(await store.verifySpokenUtterance("cafe manana")).toBe(true);

    await store.clearPassphrase();
    expect(await store.hasPassphrase()).toBe(false);
    expect(await store.verifySpokenUtterance("cafe manana")).toBe(false);
    // Clearing is idempotent.
    await store.clearPassphrase();
    expect(await store.hasPassphrase()).toBe(false);
  });

  test("rejects invalid passphrases without writing state", async () => {
    const { store } = makeStore();

    expect(() => store.setPassphrase("abc")).toThrow("between 4 and 128");
    expect(() => store.setPassphrase("!!!!")).toThrow("at least 4 letters or numbers");
    expect(() => store.setPassphrase("good\0pass")).toThrow("NUL");
    expect(() => store.setPassphrase("a".repeat(129))).toThrow("between 4 and 128");
    expect(await store.hasPassphrase()).toBe(false);

    expect(() => validatePhoneLinePassphrase("   ")).toThrow();
    expect(validatePhoneLinePassphrase("  saffron velvet  ")).toBe("saffron velvet");
  });
});

describe("verifySpokenUtterance", () => {
  test("matches exact, case-insensitive, accented, decomposed, and punctuation variants", async () => {
    const { store } = makeStore();
    await store.setPassphrase("café mañana");

    for (const utterance of [
      "café mañana",
      "CAFÉ MAÑANA",
      "cafe manana",
      "cafe\u0301 man\u0303ana",
      "  CAFÉ,   MAÑANA!  ",
      "…café — mañana…",
    ]) {
      expect(await store.verifySpokenUtterance(utterance), utterance).toBe(true);
    }

    // Also works when the stored passphrase itself is decomposed (NFD).
    await store.setPassphrase("cafe\u0301 man\u0303ana");
    expect(await store.verifySpokenUtterance("café mañana")).toBe(true);
  });

  test("finds the passphrase inside a bounded sliding token window with ASR filler", async () => {
    const { store } = makeStore();
    await store.setPassphrase("café mañana");

    expect(await store.verifySpokenUtterance("Hola Marta, es cafe manana por favor")).toBe(true);
    expect(await store.verifySpokenUtterance("Sí, café mañana es lo que digo")).toBe(true);
  });

  test("rejects partial, colliding substring, wrong-order, empty, and cleared utterances", async () => {
    const { store } = makeStore();
    await store.setPassphrase("café mañana");

    expect(await store.verifySpokenUtterance("café")).toBe(false);
    expect(await store.verifySpokenUtterance("mañana")).toBe(false);
    expect(await store.verifySpokenUtterance("manana cafe")).toBe(false);
    expect(await store.verifySpokenUtterance("")).toBe(false);
    expect(await store.verifySpokenUtterance("   ")).toBe(false);

    // Token-window matching must not accept substrings of individual tokens.
    await store.setPassphrase("blue fox");
    expect(await store.verifySpokenUtterance("blueberry foxhound")).toBe(false);
    expect(await store.verifySpokenUtterance("blue fox")).toBe(true);

    await store.clearPassphrase();
    expect(await store.verifySpokenUtterance("blue fox")).toBe(false);
  });

  test("rejects punctuation-padded short passphrases and oversized utterances", async () => {
    const { store } = makeStore();
    for (const weak of ["a---", "!i!!", "a\u0301\u0301\u0301", "ab-c"]) {
      expect(() => store.setPassphrase(weak)).toThrow();
    }
    await store.setPassphrase("blue fox");
    const huge = `${"word ".repeat(2_000)}blue fox`;
    expect(await store.verifySpokenUtterance(huge)).toBe(false);
  });

  test("normalizes spoken tokens consistently", () => {
    expect(normalizeSpokenTokens("  CAFÉ,   mañana!! ")).toEqual(["cafe", "manana"]);
    expect(normalizeSpokenTokens("... --- ...")).toEqual([]);
  });
});

describe("scrubPassphrase", () => {
  test("redacts single and multiple occurrences while preserving surrounding text", async () => {
    const { store } = makeStore();
    await store.setPassphrase("café mañana");

    expect(await store.scrubPassphrase("Hola, café mañana!")).toBe(
      `Hola, ${REDACTED_PASSPHRASE_TOKEN}!`,
    );
    expect(await store.scrubPassphrase("Hola, cafe manana y CAFÉ!! MAÑANA, gracias.")).toBe(
      `Hola, ${REDACTED_PASSPHRASE_TOKEN} y ${REDACTED_PASSPHRASE_TOKEN}, gracias.`,
    );
    expect(await store.scrubPassphrase("café mañana café mañana")).toBe(
      `${REDACTED_PASSPHRASE_TOKEN} ${REDACTED_PASSPHRASE_TOKEN}`,
    );
  });

  test("leaves unrelated words and partial matches untouched", async () => {
    const { store } = makeStore();
    await store.setPassphrase("café mañana");

    const unrelated = "Me gusta el café por la mañana en la cafetería.";
    expect(await store.scrubPassphrase(unrelated)).toBe(unrelated);
    const partial = "Solo café o solo mañana.";
    expect(await store.scrubPassphrase(partial)).toBe(partial);
  });

  test("is a no-op when no passphrase is configured", async () => {
    const { store } = makeStore();
    const text = "Hola, café mañana!";
    expect(await store.scrubPassphrase(text)).toBe(text);
    expect(await store.scrubPassphrase("")).toBe("");
  });
});

/** What a release before the spellings makes of the file: it checks these and reads one field. */
function readAsBefore(store: PhoneLinePassphraseStore): unknown {
  const envelope = envelopeOf(store.encryptedPath);
  expect(envelope).toMatchObject({ v: 1, alg: "aes-256-gcm" });
  const bytes = (field: "iv" | "tag" | "ct") => Buffer.from(envelope[field], "base64");
  const decipher = createDecipheriv("aes-256-gcm", readFileSync(store.keyPath), bytes("iv"));
  decipher.setAAD(Buffer.from("overseer:phone-line-passphrase:v1", "utf8"));
  decipher.setAuthTag(bytes("tag"));
  const text = Buffer.concat([decipher.update(bytes("ct")), decipher.final()]).toString("utf8");
  return (JSON.parse(text) as { passphrase?: unknown }).passphrase;
}

const HARBOR: PassphraseSpeller = async () => [{ part: "harbour", spellings: ["harbor"] }];

/** Runs `keepSpellings` for one test. */
function kept(store: PhoneLinePassphraseStore, write: PassphraseSpeller) {
  const closing = new AbortController();
  const errors: unknown[] = [];
  const done = store.keepSpellings(write, {
    signal: closing.signal,
    onError: (error) => errors.push(error),
  });
  return {
    errors,
    async [Symbol.asyncDispose]() {
      closing.abort();
      await done;
    },
  };
}
const opens = (store: PhoneLinePassphraseStore, words: string) =>
  store.verifySpokenUtterance(`It's ${words}, thanks`);

describe("the spellings of a passphrase", () => {
  test("are written for one that was saved before, once, and are scrubbed", async () => {
    const { dir, store } = makeStore();
    await store.setPassphrase("amber harbour");
    // The file as every release so far has written it.
    expect(readAsBefore(store)).toBe("amber harbour");
    expect(await opens(store, "amber harbor")).toBe(false);

    const asked: string[] = [];
    const write: PassphraseSpeller = (passphrase, signal) => {
      asked.push(passphrase);
      return HARBOR(passphrase, signal);
    };
    {
      await using _ = kept(store, write);
      await until(() => opens(store, "amber harbor"));
    }
    expect(await opens(store, "amber harbour")).toBe(true);
    expect(await store.scrubPassphrase("Amber harbor, amber harbour and ambers")).toBe(
      `${REDACTED_PASSPHRASE_TOKEN}, ${REDACTED_PASSPHRASE_TOKEN} and ambers`,
    );

    // After a restart they are there, and nobody is asked again.
    const restarted = new PhoneLinePassphraseStore(dir);
    await using _ = kept(restarted, write);
    expect(await opens(restarted, "amber harbor")).toBe(true);
    await restarted.hasPassphrase();
    expect(asked).toEqual(["amber harbour"]);
  });

  test("leave a file that the release before still reads", async () => {
    const { store } = makeStore();
    await store.setPassphrase("amber harbour");
    await using _ = kept(store, HARBOR);
    await until(() => opens(store, "amber harbor"));
    expect(readAsBefore(store)).toBe("amber harbour");
    const raw = readFileSync(store.encryptedPath, "utf8");
    expect(raw).not.toMatch(/harbou?r/u);
    expect(statSync(store.encryptedPath).mode & 0o777).toBe(0o600);
  });

  test("a save does not wait for them, and joined words match meanwhile", async () => {
    const { store } = makeStore();
    const asked: string[] = [];
    await using _ = kept(store, (passphrase, signal) => {
      asked.push(passphrase);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    });
    await store.setPassphrase("amber harbour");
    await until(() => asked.length);
    expect(await opens(store, "amberharbour")).toBe(true);
    expect(await opens(store, "amber harbor")).toBe(false);
  });

  test("those of a replaced or cleared passphrase are dropped", async () => {
    const { store } = makeStore();
    await store.setPassphrase("amber harbour");
    const answers = new Map<string, () => void>();
    await using _ = kept(store, async (passphrase, signal) => {
      await new Promise<void>((resolve) => answers.set(passphrase, resolve));
      return HARBOR(passphrase, signal);
    });
    await until(() => answers.has("amber harbour"));
    await store.setPassphrase("silver harbour");
    answers.get("amber harbour")!();
    await until(() => answers.has("silver harbour"));
    expect(readAsBefore(store)).toBe("silver harbour");
    expect(await opens(store, "amber harbor")).toBe(false);
    expect(await opens(store, "silver harbor")).toBe(false);

    await store.clearPassphrase();
    answers.get("silver harbour")!();
    await store.setPassphrase("golden harbour");
    await until(() => answers.has("golden harbour"));
    expect(readAsBefore(store)).toBe("golden harbour");
    answers.get("golden harbour")!();
    await until(() => opens(store, "golden harbor"));
  });

  test.each([
    [
      "a new passphrase",
      (store: PhoneLinePassphraseStore) => store.setPassphrase("silver harbour"),
    ],
    ["clearing it", (store: PhoneLinePassphraseStore) => store.clearPassphrase()],
  ])("%s gives up the request for the one before", async (_, change) => {
    const { store } = makeStore();
    await store.setPassphrase("amber harbour");
    const asked: string[] = [];
    let givenUp = false;
    await using run = kept(store, (passphrase, signal) => {
      asked.push(passphrase);
      if (passphrase !== "amber harbour") return HARBOR(passphrase, signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => {
          givenUp = true;
          reject(signal.reason);
        }),
      );
    });
    await until(() => asked.length);
    await change(store);
    expect(givenUp).toBe(true);

    await store.setPassphrase("silver harbour");
    await until(() => opens(store, "silver harbor"));
    expect(new Set(asked)).toEqual(new Set(["amber harbour", "silver harbour"]));
    // It was given up, and did not fail.
    expect(run.errors).toEqual([]);
  });

  test("are tried again later after a failure, which harms nothing", async () => {
    using _ = stoppedClock();
    const { store } = makeStore();
    await store.setPassphrase("amber harbour");
    let tries = 0;
    await using run = kept(store, async (passphrase, signal) => {
      if (++tries < 3) throw new Error("no credit");
      return HARBOR(passphrase, signal);
    });
    // Each failure doubles the wait.
    for (const [failed, waitMs] of [
      [1, 60_000],
      [2, 120_000],
    ] as const) {
      await until(() => run.errors.length === failed);
      jest.advanceTimersByTime(waitMs - 1);
      expect(await opens(store, "amber harbour")).toBe(true);
      expect(tries).toBe(failed);
      jest.advanceTimersByTime(1);
      await until(() => tries === failed + 1);
    }
    await until(() => opens(store, "amber harbor"));
  });
});
