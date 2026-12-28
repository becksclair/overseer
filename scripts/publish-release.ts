import { $ } from "bun";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import {
  deriveEd25519PublicKeyFromPrivatePem,
  formatLinuxReleaseSigningPayload,
  signLinuxReleasePayload,
  verifyLinuxReleaseSignature,
} from "../apps/desktop/src/linux-release-signature.ts";
import {
  inspectAndroidReleaseIdentity,
  type AndroidReleaseIdentity,
} from "./android-release-version";
import { defaultConfigPath, LAUNCH_AGENT_LABEL, prepareRequestPath } from "./ipad-updater";
import { readOptionalReleaseConfig, readReleaseConfig, releaseEnvPath } from "./release-config";

const root = resolve(import.meta.dir, "..");
const arch = process.arch;

export type LinuxSigningConfig = {
  keyPath: string;
  privateKeyPem: string;
  publicKeyBase64: string;
  signer: string;
};

type PublishConfig = {
  baseUrl: string;
  sshHost: string;
  remoteRoot: string;
  firebase: { path: string; projectId: string };
  linuxBuildHost?: string;
  linuxBuildRepo?: string;
  linuxArch?: "x64" | "arm64";
  linuxSigning?: LinuxSigningConfig;
};

export type ReleaseRecord = {
  tag: string;
  commit: string;
  arch: string;
  linuxArch?: "x64" | "arm64";
  linuxSigner?: string;
  macRequirement: string;
  androidSigner: string;
  files: Record<string, string>;
};

const REMOTE_LINUX_OUT_PREFIX = "OVERSEER_LINUX_OUT=";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export const REMOTE_LINUX_REPO_EXPAND_SNIPPET =
  'case "$repo" in "~/"*) repo="$HOME/${repo:2}" ;; esac';

const REMOTE_LINUX_BUILD_SCRIPT = `
set -euo pipefail
repo="$1"
tag="$2"
commit="$3"
base_url="$4"
expected_arch="$5"
linux_signing_public_key="$6"
if [ -z "$linux_signing_public_key" ]; then
  echo "Missing OVERSEER_LINUX_SIGNING_PUBLIC_KEY" >&2
  exit 1
fi
${REMOTE_LINUX_REPO_EXPAND_SNIPPET}
actual_arch="$(uname -m)"
case "$actual_arch" in
  x86_64) actual_arch="x64" ;;
  aarch64|arm64) actual_arch="arm64" ;;
esac
if [ "$actual_arch" != "$expected_arch" ]; then
  echo "Remote Linux builder arch $actual_arch != expected $expected_arch" >&2
  exit 1
fi
git -C "$repo" fetch origin --tags >&2
resolved="$(git -C "$repo" rev-parse --verify "\${tag}^{commit}")"
if [ "$resolved" != "$commit" ]; then
  echo "Remote tag $tag resolved to $resolved, expected $commit" >&2
  exit 1
fi
# /tmp is often a RAM disk that fills up, so the whole build uses temporary space on disk.
export TMPDIR="\${TMPDIR:-/var/tmp}"
work="$(mktemp -d "$TMPDIR/overseer-linux-release-XXXXXX")"
wt="$work/repo"
out="$work/out"
cleanup() {
  status=$?
  git -C "$repo" worktree remove --force "$wt" >/dev/null 2>&1 || true
  rm -rf "$wt"
  if [ "$status" -ne 0 ]; then
    rm -rf "$work"
  fi
}
trap cleanup EXIT
git -C "$repo" worktree add --detach "$wt" "$commit" >&2
mkdir -p "$out"
# The tag's pinned Bun compiles the daemon, whichever one this host's login shell finds first.
bun_version="$(sed -n 's/.*"packageManager": "bun@\\([^"]*\\)".*/\\1/p' "$wt/package.json")"
mise install "bun@$bun_version" >&2
PATH="$(mise where "bun@$bun_version")/bin:$PATH"
export PATH
(cd "$wt" && bun install --frozen-lockfile >&2 && OVERSEER_UPDATES_ORIGIN="$base_url" OVERSEER_LINUX_SIGNING_PUBLIC_KEY="$linux_signing_public_key" bun run release:linux --publishable --output "$out" >&2)
printf '${REMOTE_LINUX_OUT_PREFIX}%s\\n' "$out"
`;

const expandHome = (path: string, home: string) =>
  path.startsWith("~/") ? join(home, path.slice(2)) : path;

export async function loadLinuxSigningKey(
  configuredPath?: string,
  home = homedir(),
): Promise<LinuxSigningConfig> {
  const keyPath = configuredPath
    ? expandHome(configuredPath, home)
    : join(home, ".config/overseer/releases/linux-signing.pem");
  if (!existsSync(keyPath)) {
    throw new Error(
      `Linux release signing key is missing at ${keyPath} (generate one with: openssl genpkey -algorithm ED25519 -out ${keyPath})`,
    );
  }
  const privateKeyPem = await readFile(keyPath, "utf8");
  try {
    const { publicKeyBase64, signer } = deriveEd25519PublicKeyFromPrivatePem(privateKeyPem);
    return { keyPath, privateKeyPem, publicKeyBase64, signer };
  } catch (error) {
    throw new Error(
      `Linux release signing key at ${keyPath} must be an Ed25519 PEM private key: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function parseRemoteLinuxOut(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(REMOTE_LINUX_OUT_PREFIX));
  const remoteOut = lines.at(-1)?.slice(REMOTE_LINUX_OUT_PREFIX.length) ?? "";
  if (
    !/^\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*overseer-linux-release-[A-Za-z0-9]{6,}\/out$/.test(
      remoteOut,
    )
  ) {
    throw new Error(`unexpected remote Linux build output directory: ${remoteOut}`);
  }
  return remoteOut;
}

async function buildRemoteLinuxArchive(
  config: PublishConfig,
  identity: AndroidReleaseIdentity,
  destinationDir: string,
  linuxSigningPublicKey: string,
): Promise<{ archiveName: string; linuxArch: "x64" | "arm64" }> {
  const host = config.linuxBuildHost;
  if (!host) throw new Error("OVERSEER_LINUX_BUILD_SSH_HOST is required for remote Linux builds");
  const repo = config.linuxBuildRepo ?? "~/projects/overseer";
  const linuxArch = config.linuxArch ?? "x64";
  const archiveName = `Overseer-${identity.versionName}-linux-${linuxArch}.tar.gz`;
  const remoteCmd = `bash -l -s -- ${[
    repo,
    identity.releaseTag,
    identity.sourceCommit,
    config.baseUrl,
    linuxArch,
    linuxSigningPublicKey,
  ]
    .map(shellQuote)
    .join(" ")}`;
  const result =
    await $`ssh -o BatchMode=yes -- ${host} ${remoteCmd} < ${new Response(REMOTE_LINUX_BUILD_SCRIPT)}`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    throw new Error(
      `Remote Linux build on ${host} failed (${result.exitCode})${stderr ? `:\n${stderr}` : ""}`,
    );
  }
  const remoteOut = parseRemoteLinuxOut(result.stdout.toString());
  const remoteWork = dirname(remoteOut);
  try {
    await $`rsync -rtp -s -e "ssh -o BatchMode=yes" -- ${`${host}:${remoteOut}/${archiveName}`} ${join(destinationDir, archiveName)}`;
  } finally {
    const cleanupCmd = `rm -rf -- ${shellQuote(remoteWork)}`;
    await $`ssh -o BatchMode=yes -- ${host} ${cleanupCmd}`.nothrow();
  }
  return { archiveName, linuxArch };
}

async function channel(
  { sshHost, remoteRoot }: PublishConfig,
  command: string,
  identity: AndroidReleaseIdentity,
  ...args: string[]
) {
  const script = Bun.file(join(import.meta.dir, "release-channel.py"));
  const parameters = [
    command,
    remoteRoot,
    identity.releaseTag,
    identity.sourceCommit,
    arch,
    ...args,
  ];
  // All SSH arguments are validated release config, release identifiers, or a mkdtemp path.
  return (await $`ssh -o BatchMode=yes ${sshHost} python3 - ${parameters} < ${script}`.quiet())
    .text()
    .trim();
}

type ServedFile = { sha256: string; size: number };

// The host may not resolve its own tailnet name, so connect to its tailnet address directly.
const REMOTE_DIGEST_SCRIPT = `
set -euo pipefail
address="$(tailscale ip -4 | head -n 1)"
curl -fsS --proto =https --max-time 300 --resolve "$1:$2:$address" -- "$3" |
  python3 -c 'import hashlib, sys
digest, size = hashlib.sha256(), 0
while chunk := sys.stdin.buffer.read(1 << 20):
    digest.update(chunk)
    size += len(chunk)
print(digest.hexdigest(), size)'
`;

/** Hash what the release host serves over HTTPS, without pulling it across the slower tailnet. */
async function digestOnReleaseHost(sshHost: string, url: string): Promise<ServedFile> {
  const { hostname, port } = new URL(url);
  const command = `bash -s -- ${[hostname, port || "443", url].map(shellQuote).join(" ")}`;
  const output = (
    await $`ssh -o BatchMode=yes -- ${sshHost} ${command} < ${new Response(REMOTE_DIGEST_SCRIPT)}`.quiet()
  )
    .text()
    .trim();
  const match = /^([a-f0-9]{64}) (\d+)$/.exec(output);
  if (!match) throw new Error(`Release host returned no digest for ${url}`);
  return { sha256: match[1]!, size: Number(match[2]) };
}

export async function sha256(stream: ReadableStream<Uint8Array>) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

/** SDK 37 labels certificates by signature scheme; the same key can occur more than once. */
export function readApkSigner(output: string): string {
  const fingerprints = new Set(
    Array.from(
      output.matchAll(
        /^(?:Signer #\d+|V[\d.]+ Signer(?: #\d+)?:) certificate SHA-256 digest: ([a-f0-9]{64})$/gim,
      ),
      (match) => match[1]!.toLowerCase(),
    ),
  );
  if (fingerprints.size !== 1) throw new Error("Expected one APK release signing certificate");
  return [...fingerprints][0]!;
}

/** Without these an installed app cannot register for any push, and nothing on the phone says so. */
export function requireApkPushConfig(resources: string, projectId: string): void {
  const value = (name: string) =>
    new RegExp(`\\bstring/${name}\\s+\\(\\) "([^"]+)"`).exec(resources)?.[1];
  for (const name of ["google_app_id", "google_api_key", "gcm_defaultSenderId"]) {
    if (!value(name)) throw new Error(`The release APK has no Firebase ${name}`);
  }
  if (value("project_id") !== projectId)
    throw new Error("The release APK belongs to a different Firebase project");
}

/** The client file Firebase issues for this app, checked before a release spends time building. */
export async function readFirebaseClient(
  configuredPath: string,
  home = homedir(),
): Promise<{ path: string; projectId: string }> {
  const path = expandHome(configuredPath, home);
  if (!existsSync(path)) throw new Error(`Firebase configuration is missing at ${path}`);
  let file: {
    project_info?: { project_id?: string };
    client?: { client_info?: { android_client_info?: { package_name?: string } } }[];
  } | null;
  try {
    file = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // The parser quotes the text it stopped at, which can be the API key.
    throw new Error(`Firebase configuration at ${path} is not readable JSON`);
  }
  const projectId = file?.project_info?.project_id;
  const packages = file?.client?.map((c) => c.client_info?.android_client_info?.package_name);
  if (!projectId || !packages?.includes("com.heliasar.overseer"))
    throw new Error(`Firebase configuration at ${path} is not for com.heliasar.overseer`);
  return { path, projectId };
}

/**
 * Run a primary local build concurrently with an optional background task, settling the
 * background task cleanly before rethrowing if the local build fails.
 */
export async function runWithBackgroundTask<Primary, Background>(
  primary: () => Promise<Primary>,
  backgroundPromise?: Promise<Background>,
): Promise<{ primary: Primary; background: Background | undefined }> {
  // Attach a rejection handler up front so a fast background failure never causes an unhandled
  // rejection while primary work is still running.
  backgroundPromise?.catch(() => undefined);
  let primaryResult: Primary;
  try {
    primaryResult = await primary();
  } catch (error) {
    if (backgroundPromise) await Promise.allSettled([backgroundPromise]);
    throw error;
  }
  const backgroundResult = backgroundPromise ? await backgroundPromise : undefined;
  return { primary: primaryResult, background: backgroundResult };
}

export async function verifyPublishedReleaseOverHttps(options: {
  baseUrl: string;
  tag: string;
  record: ReleaseRecord;
  expectedLinuxPublicKeyBase64?: string;
  digestServed: (url: string) => Promise<ServedFile>;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const {
    baseUrl,
    tag,
    record,
    expectedLinuxPublicKeyBase64,
    digestServed,
    fetchImpl = fetch,
  } = options;
  const versionName = tag.slice(1);
  const linuxArch = record.linuxArch;
  const linuxArchiveName = linuxArch
    ? `Overseer-${versionName}-linux-${linuxArch}.tar.gz`
    : undefined;
  const linuxSigName = linuxArchiveName ? `${linuxArchiveName}.sig` : undefined;
  const linuxFeedName = linuxArch ? `linux-${linuxArch}.json` : undefined;

  const sizes = new Map<string, number>();
  const texts = new Map<string, string>();

  await Promise.all(
    Object.entries(record.files).map(async ([name, digest]) => {
      const url = `${baseUrl}/releases/${tag}/${name}`;
      const small = name.endsWith(".json") || name.endsWith(".sig");
      const response = await fetchImpl(url, {
        method: small ? "GET" : "HEAD",
        redirect: "error",
        cache: "no-store",
      });
      if (response.status !== 200) throw new Error(`HTTPS download failed verification: ${url}`);

      let actualSha: string;
      if (small) {
        const bytes = Buffer.from(await response.arrayBuffer());
        actualSha = createHash("sha256").update(bytes).digest("hex");
        texts.set(name, bytes.toString("utf8"));
      } else {
        const served = await digestServed(url);
        if (Number(response.headers.get("content-length")) !== served.size) {
          throw new Error(`HTTPS download failed verification: ${url}`);
        }
        actualSha = served.sha256;
        sizes.set(name, served.size);
      }
      if (actualSha !== digest) throw new Error(`HTTPS download failed verification: ${url}`);
    }),
  );
  const linuxArchiveSize = sizes.get(linuxArchiveName ?? "");
  const linuxSigText = texts.get(linuxSigName ?? "");
  const linuxFeedText = texts.get(linuxFeedName ?? "");

  if (expectedLinuxPublicKeyBase64 !== undefined || record.linuxSigner !== undefined) {
    if (
      !linuxArch ||
      !expectedLinuxPublicKeyBase64 ||
      !record.linuxSigner ||
      !linuxArchiveName ||
      !linuxSigName ||
      !linuxFeedName ||
      linuxArchiveSize === undefined ||
      linuxSigText === undefined ||
      linuxFeedText === undefined
    ) {
      throw new Error(`HTTPS Linux release signature artifacts missing for ${tag}`);
    }
    const detachedSignature = linuxSigText.replace(/\r?\n$/u, "");
    const linuxSha = record.files[linuxArchiveName]!;
    const payload = formatLinuxReleaseSigningPayload({
      version: versionName,
      arch: linuxArch,
      filename: linuxArchiveName,
      size: linuxArchiveSize,
      sha256: linuxSha,
    });
    if (
      !verifyLinuxReleaseSignature({
        payload,
        signatureBase64: detachedSignature,
        expectedPublicKeyBase64: expectedLinuxPublicKeyBase64,
        expectedSigner: record.linuxSigner,
      })
    ) {
      throw new Error(`HTTPS detached Linux signature failed verification: ${linuxSigName}`);
    }

    const feed = JSON.parse(linuxFeedText) as Record<string, unknown>;
    const expectedArchiveUrl = `${baseUrl}/releases/${tag}/${linuxArchiveName}`;
    if (
      feed.version !== versionName ||
      feed.url !== expectedArchiveUrl ||
      feed.sha256 !== linuxSha ||
      feed.size !== linuxArchiveSize ||
      typeof feed.signature !== "string" ||
      typeof feed.signer !== "string" ||
      feed.signer !== record.linuxSigner ||
      feed.signature !== detachedSignature ||
      !verifyLinuxReleaseSignature({
        payload,
        signatureBase64: feed.signature,
        expectedPublicKeyBase64: expectedLinuxPublicKeyBase64,
        expectedSigner: feed.signer,
      })
    ) {
      throw new Error(`HTTPS Linux feed signature failed verification: ${linuxFeedName}`);
    }
  }
}

async function build(config: PublishConfig, identity: AndroidReleaseIdentity) {
  const { baseUrl } = config;
  const { versionName, versionCode, releaseTag, sourceCommit } = identity;
  const output = join(root, "dist/releases", releaseTag);
  const mac = join(output, "mac");
  const files = join(output, "channel");
  await mkdir(files, { recursive: true });

  const sdk = process.env.ANDROID_HOME;
  if (!sdk) throw new Error("Set ANDROID_HOME on the release Mac");
  const properties =
    process.env.OVERSEER_ANDROID_SIGNING_PROPERTIES ??
    join(homedir(), ".config/overseer/releases/android-signing.properties");
  if (!existsSync(properties)) throw new Error("Android release signing properties are missing");
  const tools = (await readdir(join(sdk, "build-tools")))
    .filter((x) => /^\d+\.\d+\.\d+$/.test(x))
    .toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  if (!tools) throw new Error("Android SDK Build Tools are missing");
  const tool = (name: string) => join(sdk, "build-tools", tools, name);
  // Both builds embed the origin this publish verifies, whatever their own config says.
  const optional = readOptionalReleaseConfig("OVERSEER_ARCORE_API_KEY");
  const env = { ...process.env, OVERSEER_UPDATES_ORIGIN: baseUrl };

  const linuxPromise = config.linuxBuildHost
    ? buildRemoteLinuxArchive(config, identity, files, config.linuxSigning!.publicKeyBase64)
    : undefined;

  const { primary, background: linuxResult } = await runWithBackgroundTask(async () => {
    await $`bun run release:mac --publishable --output ${mac}`.cwd(root).env(env);
    const macRequirement = (await $`codesign -dr- ${join(mac, "Overseer.app")}`.quiet())
      .text()
      .trim();
    if (!macRequirement.startsWith("designated => "))
      throw new Error("Mac release signing requirement missing");
    await $`bun run android:sync`.cwd(root);
    await $`mise exec -- ./apps/android/android/gradlew -p apps/android/android :app:assembleRelease --console=plain -PoverseerReleaseTag=${releaseTag} -PoverseerReleaseSourceCommit=${sourceCommit}`
      .cwd(root)
      .env({
        ...env,
        OVERSEER_ANDROID_SIGNING_PROPERTIES: properties,
        OVERSEER_ANDROID_GOOGLE_SERVICES_JSON: config.firebase.path,
        ...(optional.OVERSEER_ARCORE_API_KEY
          ? { OVERSEER_ARCORE_API_KEY: optional.OVERSEER_ARCORE_API_KEY }
          : {}),
      });

    const apkName = `Overseer-${versionName}.apk`;
    const apk = join(files, apkName);
    await copyFile(
      join(root, "apps/android/android/app/build/outputs/apk/release/app-release.apk"),
      apk,
    );
    const certificates = (
      await $`mise exec -- ${tool("apksigner")} verify --print-certs ${apk}`.cwd(root).quiet()
    ).text();
    const androidSigner = readApkSigner(certificates);
    const badging = (await $`${tool("aapt")} dump badging ${apk}`.quiet()).text();
    if (
      !badging.startsWith(
        `package: name='com.heliasar.overseer' versionCode='${versionCode}' versionName='${versionName}'`,
      )
    )
      throw new Error("APK package or version differs from the tagged release");
    // A shell error would print the captured output, which holds the app's API keys.
    const resources = await $`${tool("aapt2")} dump resources ${apk}`.quiet().nothrow();
    if (resources.exitCode !== 0) throw new Error("Cannot read the resources of the release APK");
    requireApkPushConfig(resources.text(), config.firebase.projectId);
    const zipName = `Overseer-${versionName}-mac-${arch}.zip`;
    await copyFile(join(mac, zipName), join(files, zipName));
    return { macRequirement, androidSigner, apkName, zipName };
  }, linuxPromise);
  const { macRequirement, androidSigner, apkName, zipName } = primary;

  const record: ReleaseRecord = {
    tag: releaseTag,
    commit: sourceCommit,
    arch,
    ...(linuxResult ? { linuxArch: linuxResult.linuxArch } : {}),
    macRequirement,
    androidSigner,
    files: {},
  };
  const digest = (name: string) => sha256(Bun.file(join(files, name)).stream());
  record.files[zipName] = await digest(zipName);
  record.files[apkName] = await digest(apkName);
  const url = (name: string) => `${baseUrl}/releases/${releaseTag}/${name}`;
  const updateTo = {
    version: versionName,
    name: `Overseer ${versionName}`,
    url: url(zipName),
    sha256: record.files[zipName],
    size: (await stat(join(files, zipName))).size,
  };
  const feeds: Record<string, unknown> = {
    [`mac-${arch}.json`]: {
      currentRelease: versionName,
      releases: [{ version: versionName, updateTo }],
    },
    "android.json": { versionName, versionCode, url: url(apkName), sha256: record.files[apkName] },
  };
  if (linuxResult) {
    const linuxSha = await digest(linuxResult.archiveName);
    const linuxSize = (await stat(join(files, linuxResult.archiveName))).size;
    const payload = formatLinuxReleaseSigningPayload({
      version: versionName,
      arch: linuxResult.linuxArch,
      filename: linuxResult.archiveName,
      size: linuxSize,
      sha256: linuxSha,
    });
    const signed = signLinuxReleasePayload(payload, config.linuxSigning!.privateKeyPem);
    const sigName = `${linuxResult.archiveName}.sig`;
    await Bun.write(join(files, sigName), `${signed.signature}\n`);
    record.linuxSigner = signed.signer;
    record.files[linuxResult.archiveName] = linuxSha;
    record.files[sigName] = await digest(sigName);
    feeds[`linux-${linuxResult.linuxArch}.json`] = {
      version: versionName,
      name: `Overseer ${versionName}`,
      url: url(linuxResult.archiveName),
      sha256: linuxSha,
      size: linuxSize,
      signature: signed.signature,
      signer: signed.signer,
    };
  }
  for (const [name, value] of Object.entries(feeds)) {
    await Bun.write(join(files, name), JSON.stringify(value) + "\n");
    record.files[name] = await digest(name);
  }
  await Bun.write(join(files, "release.json"), JSON.stringify(record) + "\n");
  return { files, record };
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  return trimmed || undefined;
}

function readLaunchAgentDefaultOrigin(configPath = defaultConfigPath()): string | undefined {
  try {
    const fileOrigin = normalizeOrigin(
      parseEnv(readFileSync(releaseEnvPath(), "utf8")).OVERSEER_UPDATES_ORIGIN,
    );
    if (fileOrigin) return fileOrigin;
  } catch {}
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as { updatesOrigin?: unknown };
    return typeof cfg.updatesOrigin === "string" ? normalizeOrigin(cfg.updatesOrigin) : undefined;
  } catch {
    return undefined;
  }
}

export type IpadSyncTriggerDeps = {
  platform?: NodeJS.Platform;
  uid?: number;
  skip?: boolean;
  envOrigin?: string;
  configExists?: () => boolean;
  launchAgentOrigin?: () => string | undefined;
  kickstartLaunchAgent?: (serviceTarget: string) => Promise<{ exitCode: number }>;
  runDirectSync?: (tag: string, baseUrl: string) => Promise<{ exitCode: number }>;
  log?: (message: string) => void;
};

/**
 * Starts the updater inside the macOS GUI session, where `xcodebuild` and `codesign` can reach the
 * login keychain even for SSH-triggered publishes. A run already in progress is left alone.
 */
async function kickstartIpadLaunchAgent(
  baseUrl: string,
  deps: IpadSyncTriggerDeps,
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const uid = deps.uid ?? process.getuid?.();
  const envOrigin = normalizeOrigin(
    deps.envOrigin !== undefined ? deps.envOrigin : process.env.OVERSEER_UPDATES_ORIGIN,
  );
  const launchAgentOrigin = (deps.launchAgentOrigin ?? readLaunchAgentDefaultOrigin)();
  const originMatchesLaunchAgent =
    launchAgentOrigin === undefined ? !envOrigin : launchAgentOrigin === normalizeOrigin(baseUrl);
  if (platform !== "darwin" || uid === undefined || !originMatchesLaunchAgent) return false;

  const kickstart =
    deps.kickstartLaunchAgent ??
    (async (target: string) => {
      const res = await $`launchctl kickstart ${target}`.quiet().nothrow();
      return { exitCode: res.exitCode };
    });
  try {
    return (await kickstart(`gui/${uid}/${LAUNCH_AGENT_LABEL}`)).exitCode === 0;
  } catch {
    return false;
  }
}

function ipadUpdateSkipped(deps: IpadSyncTriggerDeps): boolean {
  const configExists = deps.configExists ?? (() => existsSync(defaultConfigPath()));
  return (deps.skip ?? process.env.OVERSEER_SKIP_IPAD_UPDATE === "1") || !configExists();
}

/**
 * Asks the updater to build the iPad app while the release is still being published. It installs
 * only once this release is live. The updater removes the request file once it has synced; removing
 * it earlier withdraws the request.
 */
export async function requestIpadBuild(
  identity: Pick<AndroidReleaseIdentity, "releaseTag" | "sourceCommit">,
  baseUrl: string,
  deps: IpadSyncTriggerDeps & { requestPath?: string } = {},
): Promise<boolean> {
  if (ipadUpdateSkipped(deps)) return false;
  const path = deps.requestPath ?? prepareRequestPath();
  try {
    const request = { tag: identity.releaseTag, commit: identity.sourceCommit };
    await writeFile(`${path}.tmp`, `${JSON.stringify(request)}\n`, { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    if (await kickstartIpadLaunchAgent(baseUrl, deps)) return true;
    await rm(path, { force: true });
  } catch (error) {
    console.log(`Early iPad build not started: ${(error as Error).message}`);
  }
  return false;
}

/**
 * Triggers an immediate best-effort iPad update after a release activates on Vesper, falling back
 * to a direct sync when the LaunchAgent is absent or `OVERSEER_UPDATES_ORIGIN` targets a
 * non-default origin.
 */
export async function triggerIpadUpdateAfterPublish(
  tag: string,
  baseUrl: string,
  deps: IpadSyncTriggerDeps = {},
): Promise<"skipped" | "kickstarted" | "synced" | "deferred"> {
  if (ipadUpdateSkipped(deps)) return "skipped";
  const log = deps.log ?? ((message: string) => console.log(message));
  if (await kickstartIpadLaunchAgent(baseUrl, deps)) {
    log(`Triggered Svartal LaunchAgent (${LAUNCH_AGENT_LABEL}) to sync iPad for ${tag}.`);
    return "kickstarted";
  }

  const runDirectSync =
    deps.runDirectSync ??
    (async (targetTag: string, origin: string) => {
      const sync = await $`bun run scripts/ipad-updater.ts --target-tag ${targetTag}`
        .cwd(root)
        .env({ ...process.env, OVERSEER_UPDATES_ORIGIN: origin })
        .nothrow();
      return { exitCode: sync.exitCode };
    });
  try {
    const sync = await runDirectSync(tag, baseUrl);
    if (sync.exitCode === 0) return "synced";
  } catch {}
  log(`iPad update for ${tag} deferred; the Svartal LaunchAgent will retry automatically.`);
  return "deferred";
}

async function publish(tag: string) {
  const {
    OVERSEER_UPDATES_ORIGIN: baseUrl,
    OVERSEER_UPDATES_SSH_HOST: sshHost,
    OVERSEER_UPDATES_REMOTE_ROOT: remoteRoot,
    OVERSEER_ANDROID_GOOGLE_SERVICES_JSON: googleServices,
  } = readReleaseConfig(
    "OVERSEER_UPDATES_ORIGIN",
    "OVERSEER_UPDATES_SSH_HOST",
    "OVERSEER_UPDATES_REMOTE_ROOT",
    "OVERSEER_ANDROID_GOOGLE_SERVICES_JSON",
  );
  const linuxOptions = readOptionalReleaseConfig(
    "OVERSEER_LINUX_BUILD_SSH_HOST",
    "OVERSEER_LINUX_BUILD_REPO",
    "OVERSEER_LINUX_ARCH",
    "OVERSEER_LINUX_SIGNING_KEY",
  );
  const linuxSigning = linuxOptions.OVERSEER_LINUX_BUILD_SSH_HOST
    ? await loadLinuxSigningKey(linuxOptions.OVERSEER_LINUX_SIGNING_KEY)
    : undefined;
  const config: PublishConfig = {
    baseUrl,
    sshHost,
    remoteRoot,
    firebase: await readFirebaseClient(googleServices),
    ...(linuxOptions.OVERSEER_LINUX_BUILD_SSH_HOST
      ? {
          linuxBuildHost: linuxOptions.OVERSEER_LINUX_BUILD_SSH_HOST,
          linuxBuildRepo: linuxOptions.OVERSEER_LINUX_BUILD_REPO,
          linuxArch: (linuxOptions.OVERSEER_LINUX_ARCH as "x64" | "arm64" | undefined) ?? "x64",
          linuxSigning,
        }
      : {}),
  };
  const head = (await $`git rev-parse HEAD`.cwd(root).quiet()).text().trim();
  const args = ["--release-tag", tag, "--source-commit", head];
  const identity = await inspectAndroidReleaseIdentity(args);
  const started = performance.now();
  const logStage = (stage: string) =>
    console.log(`[${((performance.now() - started) / 1000).toFixed(0)}s] ${stage}`);
  let record: ReleaseRecord | null = JSON.parse(await channel(config, "inspect", identity));
  if (record && record.linuxSigner && !config.linuxSigning) {
    throw new Error(
      `Registered release ${tag} is signed (linuxSigner=${record.linuxSigner}) and requires a configured Linux signing key to verify`,
    );
  }
  if (record && config.linuxBuildHost) {
    const expectedLinuxArch = config.linuxArch ?? "x64";
    if (record.linuxArch !== expectedLinuxArch) {
      throw new Error(
        `Registered release ${tag} has linuxArch=${record.linuxArch ?? "none"}, expected ${expectedLinuxArch}`,
      );
    }
    const expectedLinuxSigner = config.linuxSigning!.signer;
    if (record.linuxSigner !== expectedLinuxSigner) {
      throw new Error(
        `Registered release ${tag} has linuxSigner=${record.linuxSigner ?? "none"}, expected ${expectedLinuxSigner}`,
      );
    }
  }
  const ipadRequested = await requestIpadBuild(identity, baseUrl);
  try {
    if (!record) {
      const built = await build(config, identity);
      logStage("Built");
      await inspectAndroidReleaseIdentity(args);
      const stage = await channel(config, "stage", identity);
      if (
        !stage.startsWith(remoteRoot + "/") ||
        !/^\.upload-[a-zA-Z0-9_]+$/.test(basename(stage)) ||
        join(remoteRoot, basename(stage)) !== stage
      )
        throw new Error("unexpected remote upload directory");
      try {
        const paths = [...Object.keys(built.record.files), "release.json"].map((name) =>
          join(built.files, name),
        );
        await $`rsync -rtp --chmod=F644 -- ${paths} ${`${sshHost}:${stage}/`}`;
        // mkdtemp creates mode 0700. Make the finished release readable by the static server.
        await $`ssh -o BatchMode=yes ${sshHost} chmod 755 ${stage}`;
        record = JSON.parse(await channel(config, "register", identity, stage)) as ReleaseRecord;
      } finally {
        await $`ssh -o BatchMode=yes ${sshHost} rm -rf -- ${stage}`.nothrow();
      }
      logStage("Uploaded");
    }
    await verifyPublishedReleaseOverHttps({
      baseUrl,
      tag,
      record,
      expectedLinuxPublicKeyBase64: config.linuxSigning?.publicKeyBase64,
      digestServed: (url) => digestOnReleaseHost(sshHost, url),
    });
    await channel(config, "activate", identity);
    logStage(`Published ${tag} at ${baseUrl}/stable/`);
  } catch (error) {
    if (ipadRequested) await rm(prepareRequestPath(), { force: true });
    throw error;
  }
  await triggerIpadUpdateAfterPublish(tag, baseUrl);
  console.log(`Installed apps are not verified yet. Next: bun run release:verify ${tag}`);
}

if (import.meta.main) {
  const [tag, ...extra] = process.argv.slice(2);
  if (!tag || extra.length) throw new Error("Usage: bun run release:publish vX.Y.Z");
  await publish(tag);
}
