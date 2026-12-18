import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { OAuthCredential, Provider, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { BrainSignInError, brainOptInSteps, signInToBrain } from "./sign-in.ts";

const CREDENTIAL: OAuthCredential = {
  type: "oauth",
  access: "synthetic-access-token",
  refresh: "synthetic-refresh-token",
  expires: 4_102_444_800_000,
  accountId: "synthetic-account",
} as OAuthCredential;

let root: string;
afterEach(() => rm(root, { recursive: true, force: true }));

async function setup() {
  root = await mkdtemp(join(tmpdir(), "brain-sign-in-"));
  const home = join(root, "home");
  await mkdir(join(home, ".codex"), { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  return { home, destination: join(home, ".overseer", "brain-credentials.json") };
}

/**
 * Pi's OpenAI Codex provider with its OAuth login replaced: it asks Pi's method question,
 * announces a device code, then runs `finish`. Nothing leaves the process.
 */
function synthetic(
  finish: (interaction: ProviderAuthInteraction) => Promise<OAuthCredential> = async () =>
    CREDENTIAL,
) {
  const calls: string[] = [];
  const provider = (): Provider => {
    const base = openaiCodexProvider();
    const oauth = {
      ...base.auth.oauth!,
      async login(interaction: ProviderAuthInteraction) {
        calls.push("login");
        const method = await interaction.prompt({
          type: "select",
          message: "Select OpenAI Codex login method:",
          options: [
            { id: "browser", label: "Browser login (default)" },
            { id: "device_code", label: "Device code login (headless)" },
          ],
        });
        calls.push(`method:${method}`);
        interaction.notify({
          type: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.example.test/device",
        });
        return finish(interaction);
      },
    };
    return new Proxy(base, {
      get: (t, p, r) => (p === "auth" ? { oauth } : Reflect.get(t, p, r)),
    });
  };
  return { provider, calls };
}

const accept = async () => true;
const ignore = () => {};

describe("brain sign-in", () => {
  test("chooses the device code, and publishes only the credential in a new 0600 file", async () => {
    const { home, destination } = await setup();
    const { provider, calls } = synthetic();
    const shown: string[] = [];
    const codes: unknown[] = [];
    const result = await signInToBrain({
      destination,
      codexDirectory: join(home, ".codex"),
      confirm: async (disclosure) => (shown.push(disclosure), true),
      onDeviceCode: (code) => codes.push(code),
      provider,
    });
    expect(result).toEqual({ status: "signed-in", destination });
    expect(calls).toEqual(["login", "method:device_code"]);
    expect(codes).toEqual([
      { verificationUri: "https://auth.example.test/device", userCode: "ABCD-EFGH" },
    ]);
    expect(shown[0]).toContain("same OAuth client the Codex CLI uses");
    expect(shown[0]).toContain(destination);
    // The daemon.env line it shows reads back as this destination, quoted or not.
    const line = shown[0]!.split("\n").find((l) => l.trimStart().startsWith("OVERSEER_BRAIN_"));
    expect(parseEnv(line!.trim()).OVERSEER_BRAIN_CREDENTIALS).toBe(destination);
    expect(shown[0]).toContain("New conversations and Reset use Brain automatically.");
    expect(shown[0]).not.toContain("Save driver");
    expect(JSON.parse(await readFile(destination, "utf8"))).toEqual({ "openai-codex": CREDENTIAL });
    expect((await stat(destination)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, ".overseer"))).mode & 0o777).toBe(0o700);
    // Only the published file is left, with no temp beside it.
    expect(await readdir(join(home, ".overseer"))).toEqual(["brain-credentials.json"]);
  });

  test("declining sends nothing and stores nothing", async () => {
    const { home, destination } = await setup();
    const { provider, calls } = synthetic();
    const result = await signInToBrain({
      destination,
      codexDirectory: join(home, ".codex"),
      confirm: async () => false,
      onDeviceCode: ignore,
      provider,
    });
    expect(result).toEqual({ status: "declined" });
    expect(calls).toEqual([]);
    // Not even its directory is created before consent.
    expect(await Bun.file(join(home, ".overseer")).exists()).toBe(false);
    expect(await readdir(home)).toEqual([".codex"]);
  });

  test.each(["file", "unreadable file", "directory", "dangling link"])(
    "an existing %s at the destination is refused unread, before consent",
    async (kind) => {
      const { home, destination } = await setup();
      await mkdir(join(home, ".overseer"), { mode: 0o700 });
      if (kind === "directory") await mkdir(destination);
      else if (kind === "dangling link") await symlink(join(home, "missing"), destination);
      else {
        await writeFile(destination, "existing", { mode: 0o600 });
        // Unreadable proves the check never opens it.
        if (kind === "unreadable file") await chmod(destination, 0o000);
      }
      const { provider, calls } = synthetic();
      let asked = false;
      await expect(
        signInToBrain({
          destination,
          codexDirectory: join(home, ".codex"),
          confirm: async () => ((asked = true), true),
          onDeviceCode: ignore,
          provider,
        }),
      ).rejects.toThrow("already exists");
      expect(asked).toBe(false);
      expect(calls).toEqual([]);
      if (kind === "unreadable file") {
        await chmod(destination, 0o600);
        expect(await readFile(destination, "utf8")).toBe("existing");
      }
    },
  );

  test("never stores inside the Codex CLI's directory, by any name, and creates nothing there", async () => {
    const { home } = await setup();
    const codex = join(home, ".codex");
    await symlink(codex, join(home, "codex-alias"));
    for (const destination of [
      join(codex, "brain.json"),
      join(codex, "new", "brain.json"),
      join(home, "codex-alias", "brain.json"),
    ]) {
      const { provider, calls } = synthetic();
      await expect(
        signInToBrain({
          destination,
          codexDirectory: codex,
          confirm: accept,
          onDeviceCode: ignore,
          provider,
        }),
      ).rejects.toThrow("never stored with the Codex CLI's");
      expect(calls).toEqual([]);
    }
    expect(await readdir(codex)).toEqual([]);
  });

  test("the daemon.env line it shows reads back as the exact path, or the path is refused", async () => {
    const { home } = await setup();
    for (const name of ["Team #2", "two  spaces ", "it's", 'say "hi"', "plain-name"]) {
      const destination = join(home, name, "brain.json");
      const line = brainOptInSteps(destination).find((step) =>
        step.trimStart().startsWith("OVERSEER_BRAIN_CREDENTIALS="),
      );
      expect(parseEnv(line!.trim()).OVERSEER_BRAIN_CREDENTIALS).toBe(destination);
    }
    const { provider, calls } = synthetic();
    await expect(
      signInToBrain({
        destination: join(home, `it's "both"`, "brain.json"),
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider,
      }),
    ).rejects.toThrow("cannot be set in daemon.env");
    expect(calls).toEqual([]);
  });

  test("a directory others can write to is refused", async () => {
    const { home } = await setup();
    const shared = join(home, "shared");
    await mkdir(shared, { mode: 0o777 });
    await chmod(shared, 0o777);
    await expect(
      signInToBrain({
        destination: join(shared, "brain.json"),
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider: synthetic().provider,
      }),
    ).rejects.toThrow("only you can write to");
  });

  test("a file created during the sign-in is left unchanged, and nothing else is written", async () => {
    const { home, destination } = await setup();
    const { provider } = synthetic(async () => {
      await mkdir(join(home, ".overseer"), { recursive: true });
      await writeFile(destination, "the other sign-in", { mode: 0o600 });
      return CREDENTIAL;
    });
    await expect(
      signInToBrain({
        destination,
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider,
      }),
    ).rejects.toThrow("created meanwhile");
    expect(await readFile(destination, "utf8")).toBe("the other sign-in");
    expect(await readdir(join(home, ".overseer"))).toEqual(["brain-credentials.json"]);
  });

  test("cancelling while waiting for approval stores nothing", async () => {
    const { home, destination } = await setup();
    const controller = new AbortController();
    const { provider } = synthetic(
      (interaction) =>
        new Promise((_, reject) => {
          interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled")));
          controller.abort();
        }),
    );
    await expect(
      signInToBrain({
        destination,
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider,
        signal: controller.signal,
      }),
    ).rejects.toThrow("Sign-in cancelled");
    expect(await Bun.file(destination).exists()).toBe(false);
  });

  test("cancelling after Pi returns, while the file is written, stores nothing", async () => {
    const { home, destination } = await setup();
    const controller = new AbortController();
    // Pi notices an abort during its own login; this one lands after it returns, as the file's
    // contents are serialized, past the check made before writing.
    const { provider } = synthetic(async () => ({
      ...CREDENTIAL,
      toJSON: () => (controller.abort(), CREDENTIAL),
    }));
    await expect(
      signInToBrain({
        destination,
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider,
        signal: controller.signal,
      }),
    ).rejects.toThrow("Sign-in cancelled");
    expect(await readdir(join(home, ".overseer"))).toEqual([]);
  });

  test("cancelling at the question is reported as cancelled, and sends nothing", async () => {
    const { home, destination } = await setup();
    const controller = new AbortController();
    const { provider, calls } = synthetic();
    await expect(
      signInToBrain({
        destination,
        codexDirectory: join(home, ".codex"),
        confirm: async () => {
          controller.abort();
          throw controller.signal.reason;
        },
        onDeviceCode: ignore,
        provider,
        signal: controller.signal,
      }),
    ).rejects.toThrow("Sign-in cancelled");
    expect(calls).toEqual([]);
  });

  test("the published file is 0600 whatever the umask", async () => {
    const { home, destination } = await setup();
    const previous = process.umask(0o477);
    try {
      await signInToBrain({
        destination,
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider: synthetic().provider,
      });
    } finally {
      process.umask(previous);
      // The umask also narrowed the new directory; reopen it so it can be removed.
      await chmod(join(home, ".overseer"), 0o700).catch(() => {});
    }
    expect((await stat(destination)).mode & 0o777).toBe(0o600);
  });

  test("a failed sign-in reports no server text, and asks no other question", async () => {
    const { home, destination } = await setup();
    const { provider } = synthetic(async () => {
      throw new Error('Invalid token response: {"access_token":"leaked-secret"}');
    });
    const failure = await signInToBrain({
      destination,
      codexDirectory: join(home, ".codex"),
      confirm: accept,
      onDeviceCode: ignore,
      provider,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BrainSignInError);
    expect(String((failure as Error).message)).toBe("Sign-in did not complete");
    expect(await Bun.file(destination).exists()).toBe(false);

    // A flow that wants a pasted code or any other answer is refused.
    const pasted = synthetic(async (interaction) => {
      await interaction.prompt({ type: "manual_code", message: "Paste the redirect URL" });
      return CREDENTIAL;
    });
    await expect(
      signInToBrain({
        destination,
        codexDirectory: join(home, ".codex"),
        confirm: accept,
        onDeviceCode: ignore,
        provider: pasted.provider,
      }),
    ).rejects.toThrow("only supports a device code");
    expect(await Bun.file(destination).exists()).toBe(false);
  });
});
