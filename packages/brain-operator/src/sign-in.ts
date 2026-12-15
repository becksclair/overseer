import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  createModels,
  type Credential,
  type CredentialStore,
  type Provider,
} from "@earendil-works/pi-ai";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

const PROVIDER_ID = "openai-codex";
const DEVICE_CODE = "device_code";

/** What the owner is shown and must accept before anything is sent. */
export function brainSignInDisclosure(destination: string): string {
  return [
    "Overseer will sign in to ChatGPT for its brain, using Pi's OpenAI Codex sign-in.",
    "- This is the same OAuth client the Codex CLI uses. Signing in adds a separate grant for",
    "  Overseer; it does not read, change or reuse ~/.codex or the Codex CLI's sign-in.",
    "- You approve it in your browser with a one-time device code; nothing is pasted back here.",
    "- OpenAI's sign-in service receives the device-code request and token exchange.",
    `- The tokens are stored only at ${destination} (mode 0600), for overseerd's brain.`,
    "- Nothing else changes: the daemon uses the file only once you configure it:",
    ...brainOptInSteps(destination).map((step) => `  ${step}`),
  ].join("\n");
}

/** The owner's steps to have new conversations use the stored sign-in; nothing does them for them. */
export function brainOptInSteps(destination: string): string[] {
  return [
    "1. Make sure ~/.overseer/daemon.env has this line, then restart Overseer:",
    `   OVERSEER_BRAIN_CREDENTIALS=${daemonEnvValue(destination)}`,
    "2. Brain is the default when Settings > Operator driver is Environment (unless OVERSEER_OPERATOR_DRIVER=t3).",
    "   If T3 Code is selected there, choose Environment or Brain and click Save driver.",
    "3. Existing conversations keep their driver until you Reset them.",
  ];
}

/**
 * `path` as a daemon.env value that reads back unchanged: bare when plain, otherwise in the one
 * quote it does not contain (daemon.env has no escapes). Undefined when no form can hold it.
 */
function daemonEnvValue(path: string): string | undefined {
  if (/^[\w./@%+,:-]+$/u.test(path)) return path;
  if (path.includes("\n")) return undefined;
  if (!path.includes("'")) return `'${path}'`;
  if (!path.includes('"')) return `"${path}"`;
  return undefined;
}

export type BrainSignInOptions = {
  /** A new file in a private directory; an existing path is refused without being read. */
  destination: string;
  /** Shown the disclosure; nothing is sent unless it resolves true. */
  confirm: (disclosure: string) => Promise<boolean>;
  /** Where the owner approves the sign-in, and the code to enter there. */
  onDeviceCode: (code: { verificationUri: string; userCode: string }) => void;
  signal?: AbortSignal;
  /** Never a destination inside this directory. Defaults to `~/.codex`. */
  codexDirectory?: string;
  /** Test seam only: a synthetic provider in place of Pi's OpenAI Codex provider. */
  provider?: () => Provider;
};

export type BrainSignInResult =
  | { status: "declined" }
  | { status: "signed-in"; destination: string };

/** A refusal whose message names no credential, account or token. */
export class BrainSignInError extends Error {
  override name = "BrainSignInError";
}

/**
 * Signs the brain in with Pi's OpenAI Codex device-code flow and stores the credential in a new
 * owner-only file. The destination must not exist: it is refused on existence alone, never read,
 * so an existing sign-in (and the daemon that refreshes it) is left untouched. The credential is
 * held in memory until the flow completes, then published with a hard link, which fails rather
 * than replace a file another sign-in created meanwhile. A declined, failed or aborted sign-in
 * leaves no file.
 */
export async function signInToBrain(options: BrainSignInOptions): Promise<BrainSignInResult> {
  const destination = resolve(options.destination);
  await checkDestination(destination, options.codexDirectory ?? join(homedir(), ".codex"));
  const accepted = await options.confirm(brainSignInDisclosure(destination)).catch((error) => {
    throwIfCancelled(options.signal);
    throw error;
  });
  throwIfCancelled(options.signal);
  if (!accepted) return { status: "declined" };
  await preparePrivateDirectory(dirname(destination));

  // A compiled binary cannot resolve Pi's lazy OAuth import without this (ADR 0001).
  registerBunOAuthFlows();
  const held = new HeldCredential();
  const models = createModels({ credentials: held });
  models.setProvider((options.provider ?? openaiCodexProvider)());
  try {
    await models.login(PROVIDER_ID, "oauth", {
      ...(options.signal && { signal: options.signal }),
      // Device code only: the browser flow's fallback is pasting a redirect URL back.
      prompt: async (prompt) => {
        if (prompt.type === "select" && prompt.options.some((o) => o.id === DEVICE_CODE))
          return DEVICE_CODE;
        throw new BrainSignInError("This sign-in only supports a device code");
      },
      notify: (event) => {
        if (event.type === "device_code")
          options.onDeviceCode({
            verificationUri: event.verificationUri,
            userCode: event.userCode,
          });
      },
    });
  } catch (error) {
    if (error instanceof BrainSignInError) throw error;
    // Pi's messages can quote a server response; only the kind of failure is reported.
    throwIfCancelled(options.signal);
    throw new BrainSignInError("Sign-in did not complete");
  }
  const credential = held.value;
  if (credential?.type !== "oauth") throw new BrainSignInError("Sign-in did not complete");
  await publish(destination, { [PROVIDER_ID]: credential }, options.signal);
  return { status: "signed-in", destination };
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new BrainSignInError("Sign-in cancelled");
}

async function checkDestination(destination: string, codexDirectory: string): Promise<void> {
  const exists = await lstat(destination).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (exists) throw new BrainSignInError(`${destination} already exists; choose a new file`);
  if (daemonEnvValue(destination) === undefined)
    throw new BrainSignInError(
      "That path cannot be set in daemon.env; choose one without quotes or line breaks",
    );
  const parent = dirname(destination);
  // Checked through any links before a directory is created, so none is ever made inside it.
  const codex = await realpath(codexDirectory).catch(() => resolve(codexDirectory));
  const real = await realPathOf(parent);
  if (real === codex || real.startsWith(codex + sep))
    throw new BrainSignInError("The brain's sign-in is never stored with the Codex CLI's");
}

/** Creates the directory only after consent, and refuses one anyone else can write to. */
async function preparePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await stat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
    throw new BrainSignInError(`${directory} must be a directory only you can write to`);
}

/** The real path of `path`, resolving its nearest existing ancestor when it does not exist yet. */
async function realPathOf(path: string): Promise<string> {
  const missing: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    try {
      return join(await realpath(current), ...missing.toReversed());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current)
        throw error;
      missing.push(basename(current));
    }
  }
}

async function publish(
  destination: string,
  contents: Record<string, Credential>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const temp = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.tmp`);
  try {
    throwIfCancelled(signal);
    await writeFile(temp, JSON.stringify(contents, null, 2), { mode: 0o600, flag: "wx" });
    // The creation mode is subject to umask, which could leave the daemon unable to read it.
    await chmod(temp, 0o600);
    // A cancellation that arrives during the write still leaves no file.
    throwIfCancelled(signal);
    await link(temp, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new BrainSignInError(`${destination} was created meanwhile; it was left unchanged`);
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

/** Holds the one credential a sign-in produces, in memory only. */
class HeldCredential implements CredentialStore {
  value: Credential | undefined;

  async read(providerId: string) {
    return providerId === PROVIDER_ID ? this.value : undefined;
  }

  async list() {
    return this.value ? [{ providerId: PROVIDER_ID, type: this.value.type }] : [];
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ) {
    if (providerId !== PROVIDER_ID) throw new BrainSignInError("Unexpected provider");
    const next = await fn(this.value);
    if (next !== undefined) this.value = next;
    return this.value;
  }

  async delete() {
    this.value = undefined;
  }
}
