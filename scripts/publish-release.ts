import { $ } from "bun";
import { apkBlocks } from "./apk-blocks.ts";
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
  withoutMac: boolean;
  firebase: { path: string; projectId: string };
  linuxBuildHost?: string;
  linuxBuildRepo?: string;
  linuxArch?: "x64" | "arm64";
  linuxSigning?: LinuxSigningConfig;
};

type BuildRecord = {
  tag: string;
  commit: string;
  linuxArch?: "x64" | "arm64";
  linuxSigner?: string;
  androidSigner: string;
  files: Record<string, string>;
};

export type ReleaseRecord = BuildRecord & {
  arch: string;
  macRequirement: string;
  macTag?: string;
};

const REMOTE_LINUX_OUT_PREFIX = "OVERSEER_LINUX_OUT=";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export const REMOTE_LINUX_REPO_EXPAND_SNIPPET =
  'case "$repo" in "~/"*) repo="$HOME/${repo:2}" ;; esac';

const linuxTempPath = "(/[A-Za-z0-9_][A-Za-z0-9._-]*)*";
const linuxOutputPath = new RegExp(`^${linuxTempPath}/overseer-linux-release-[A-Za-z0-9]{6,}/out$`);

export const LINUX_TEMP_DIR_SCRIPT = `
export TMPDIR="\${TMPDIR:-/var/tmp}"
while [[ "$TMPDIR" == */ ]]; do TMPDIR="\${TMPDIR%/}"; done
if [[ -z "$TMPDIR" || ! "$TMPDIR" =~ ^${linuxTempPath}$ ]]; then
  echo "Unsupported Linux release TMPDIR: $TMPDIR" >&2
  exit 1
fi
`;

const LINUX_BUILD_SCRIPT = `
set -euo pipefail
repo="$1"
tag="$2"
commit="$3"
base_url="$4"
expected_arch="$5"
linux_signing_public_key="$6"
builder="$7"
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
  echo "Linux builder arch $actual_arch != expected $expected_arch" >&2
  exit 1
fi
if [ "$builder" = remote ]; then
  git -C "$repo" fetch origin --tags >&2
fi
resolved="$(git -C "$repo" rev-parse --verify "refs/tags/\${tag}^{commit}")"
if [ "$resolved" != "$commit" ]; then
  echo "Tag $tag resolved to $resolved, expected $commit" >&2
  exit 1
fi
# /tmp is often a RAM disk that fills up, so the whole build uses temporary space on disk.
${LINUX_TEMP_DIR_SCRIPT}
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
  if (!linuxOutputPath.test(remoteOut)) {
    throw new Error(`unexpected remote Linux build output directory: ${remoteOut}`);
  }
  return remoteOut;
}

async function buildLinuxArchive(
  config: PublishConfig,
  identity: AndroidReleaseIdentity,
  destinationDir: string,
  linuxSigningPublicKey: string,
): Promise<{ archiveName: string; linuxArch: "x64" | "arm64" }> {
  const host = config.linuxBuildHost;
  const repo = host ? (config.linuxBuildRepo ?? "~/projects/overseer") : root;
  const linuxArch = config.linuxArch ?? "x64";
  const archiveName = `Overseer-${identity.versionName}-linux-${linuxArch}.tar.gz`;
  const args = [
    repo,
    identity.releaseTag,
    identity.sourceCommit,
    config.baseUrl,
    linuxArch,
    linuxSigningPublicKey,
    host ? "remote" : "local",
  ];
  const script = new Response(LINUX_BUILD_SCRIPT);
  const remoteCmd = `bash -l -s -- ${args.map(shellQuote).join(" ")}`;
  const result = host
    ? await $`ssh -o BatchMode=yes -- ${host} ${remoteCmd} < ${script}`.quiet().nothrow()
    : await $`bash -s -- ${args} < ${script}`.quiet().nothrow();
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    throw new Error(
      `Linux build on ${host ?? "localhost"} failed (${result.exitCode})${stderr ? `:\n${stderr}` : ""}`,
    );
  }
  const output = parseRemoteLinuxOut(result.stdout.toString());
  const work = dirname(output);
  const archive = join(output, archiveName);
  const destination = join(destinationDir, archiveName);
  try {
    if (host)
      await $`rsync -rtp -s -e "ssh -o BatchMode=yes" -- ${`${host}:${archive}`} ${destination}`;
    else await copyFile(archive, destination);
  } finally {
    if (host) await $`ssh -o BatchMode=yes -- ${host} ${`rm -rf -- ${shellQuote(work)}`}`.nothrow();
    else await rm(work, { recursive: true, force: true });
  }
  return { archiveName, linuxArch };
}

async function channel(
  { sshHost, remoteRoot, withoutMac }: PublishConfig,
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
    withoutMac ? "without-mac" : arch,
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
curl -fsS --proto =https --connect-timeout 60 --speed-limit 1 --speed-time 60 --resolve "$1:$2:$address" -- "$3" |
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

/**
 * The phone app installs the watch app that it carries. A watch takes it only from the same signer,
 * and older ones run 32-bit code.
 */
export function requireWatchApk(
  watch: { badging: string; signer: string },
  phone: { identity: string; signer: string },
): void {
  if (!watch.badging.startsWith(phone.identity))
    throw new Error("The watch app in the APK has another package or version than the phone app");
  if (watch.signer !== phone.signer)
    throw new Error("The watch app in the APK is signed with another key than the phone app");
  const architectures = /^native-code: (.*)$/m.exec(watch.badging)?.[1] ?? "";
  for (const architecture of ["arm64-v8a", "armeabi-v7a"]) {
    if (!architectures.includes(`'${architecture}'`))
      throw new Error(`The watch app in the APK has no code for ${architecture}`);
  }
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

export async function fetchReleaseFile(url: string, small: boolean, fetchImpl: typeof fetch) {
  const controller = new AbortController();
  const idle = setTimeout(
    () => controller.abort(new Error(`HTTPS verification stalled: ${url}`)),
    60_000,
  );
  try {
    const response = await fetchImpl(url, {
      method: small ? "GET" : "HEAD",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status !== 200) throw new Error(`HTTPS download failed verification: ${url}`);
    if (!small) return response.headers;

    idle.refresh();
    const chunks: Uint8Array[] = [];
    if (response.body) {
      for await (const chunk of response.body) {
        idle.refresh();
        chunks.push(chunk);
      }
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(idle);
  }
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

  const verifyFile = async (releaseTag: string, name: string, digest: string) => {
    const url = `${baseUrl}/releases/${releaseTag}/${name}`;
    const small = name.endsWith(".json") || name.endsWith(".sig");
    const result = await fetchReleaseFile(url, small, fetchImpl);
    let actualSha: string;
    if (Buffer.isBuffer(result)) {
      actualSha = createHash("sha256").update(result).digest("hex");
      texts.set(name, result.toString("utf8"));
    } else {
      const served = await digestServed(url);
      if (Number(result.get("content-length")) !== served.size) {
        throw new Error(`HTTPS download failed verification: ${url}`);
      }
      actualSha = served.sha256;
      sizes.set(name, served.size);
    }
    if (actualSha !== digest) throw new Error(`HTTPS download failed verification: ${url}`);
  };
  await Promise.all(
    Object.entries(record.files).map(([name, digest]) => verifyFile(tag, name, digest)),
  );

  if (record.macTag) {
    const version = record.macTag.slice(1);
    const feed = JSON.parse(texts.get(`mac-${record.arch}.json`)!);
    const release = feed.releases?.[0];
    const archive = `Overseer-${version}-mac-${record.arch}.zip`;
    if (
      feed.currentRelease !== version ||
      !Array.isArray(feed.releases) ||
      feed.releases.length !== 1 ||
      release?.version !== version ||
      release.updateTo?.version !== version ||
      release.updateTo.url !== `${baseUrl}/releases/${record.macTag}/${archive}`
    )
      throw new Error("Carried Mac feed does not point to the original release");
    await verifyFile(record.macTag, archive, release.updateTo.sha256);
    if (sizes.get(archive) !== release.updateTo.size)
      throw new Error("Carried Mac archive failed HTTPS verification");
  }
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
  if (!sdk) throw new Error("Set ANDROID_HOME to the Android SDK");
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

  const buildLinux = () =>
    buildLinuxArchive(config, identity, files, config.linuxSigning!.publicKeyBase64);
  const linuxPromise = config.linuxBuildHost ? buildLinux() : undefined;

  const { primary, background } = await runWithBackgroundTask(async () => {
    let macRequirement;
    if (!config.withoutMac) {
      await $`bun run release:mac --publishable --output ${mac}`.cwd(root).env(env);
      macRequirement = (await $`codesign -dr- ${join(mac, "Overseer.app")}`.quiet()).text().trim();
      if (!macRequirement.startsWith("designated => "))
        throw new Error("Mac release signing requirement missing");
    }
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
    const readSigner = async (path: string) =>
      readApkSigner(
        (
          await $`mise exec -- ${tool("apksigner")} verify --print-certs ${path}`.cwd(root).quiet()
        ).text(),
      );
    const readBadging = async (path: string) =>
      (await $`${tool("aapt")} dump badging ${path}`.quiet()).text();
    const androidSigner = await readSigner(apk);
    const packageLine = `package: name='com.heliasar.overseer' versionCode='${versionCode}' versionName='${versionName}'`;
    if (!(await readBadging(apk)).startsWith(packageLine))
      throw new Error("APK package or version differs from the tagged release");

    const watchApk = join(output, "watch.apk");
    await $`unzip -p ${apk} assets/watch.apk > ${watchApk}`;
    requireWatchApk(
      { badging: await readBadging(watchApk), signer: await readSigner(watchApk) },
      { identity: packageLine, signer: androidSigner },
    );

    // A shell error would print the captured output, which holds the app's API keys.
    const resources = await $`${tool("aapt2")} dump resources ${apk}`.quiet().nothrow();
    if (resources.exitCode !== 0) throw new Error("Cannot read the resources of the release APK");
    requireApkPushConfig(resources.text(), config.firebase.projectId);
    return { macRequirement, androidSigner, apkName };
  }, linuxPromise);
  const { macRequirement, androidSigner, apkName } = primary;
  const linuxResult = config.withoutMac ? await buildLinux() : background;

  const record: BuildRecord = {
    tag: releaseTag,
    commit: sourceCommit,
    ...(macRequirement ? { arch, macRequirement } : {}),
    ...(linuxResult ? { linuxArch: linuxResult.linuxArch } : {}),
    androidSigner,
    files: {},
  };
  const digest = (name: string) => sha256(Bun.file(join(files, name)).stream());
  record.files[apkName] = await digest(apkName);
  const blocksName = apkName + ".blocks";
  const apk = Bun.file(join(files, apkName));
  await Bun.write(join(files, blocksName), apkBlocks(await apk.bytes()));
  record.files[blocksName] = await digest(blocksName);
  const url = (name: string) => `${baseUrl}/releases/${releaseTag}/${name}`;
  const feeds: Record<string, unknown> = {
    "android.json": {
      versionName,
      versionCode,
      url: url(apkName),
      sha256: record.files[apkName],
      size: apk.size,
      blocksV1: record.files[blocksName],
    },
  };
  if (macRequirement) {
    const zipName = `Overseer-${versionName}-mac-${arch}.zip`;
    await copyFile(join(mac, zipName), join(files, zipName));
    record.files[zipName] = await digest(zipName);
    const updateTo = {
      version: versionName,
      name: `Overseer ${versionName}`,
      url: url(zipName),
      sha256: record.files[zipName],
      size: (await stat(join(files, zipName))).size,
    };
    feeds[`mac-${arch}.json`] = {
      currentRelease: versionName,
      releases: [{ version: versionName, updateTo }],
    };
  }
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

async function publish(tag: string, withoutMac: boolean) {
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
  const linuxSigning =
    withoutMac || linuxOptions.OVERSEER_LINUX_BUILD_SSH_HOST
      ? await loadLinuxSigningKey(linuxOptions.OVERSEER_LINUX_SIGNING_KEY)
      : undefined;
  const config: PublishConfig = {
    baseUrl,
    sshHost,
    remoteRoot,
    firebase: await readFirebaseClient(googleServices),
    withoutMac,
    linuxBuildHost: withoutMac ? undefined : linuxOptions.OVERSEER_LINUX_BUILD_SSH_HOST,
    linuxBuildRepo: linuxOptions.OVERSEER_LINUX_BUILD_REPO,
    linuxArch: (linuxOptions.OVERSEER_LINUX_ARCH as "x64" | "arm64" | undefined) ?? "x64",
    linuxSigning,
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
  if (record && config.linuxSigning) {
    const expectedLinuxArch = config.linuxArch ?? "x64";
    if (record.linuxArch !== expectedLinuxArch) {
      throw new Error(
        `Registered release ${tag} has linuxArch=${record.linuxArch ?? "none"}, expected ${expectedLinuxArch}`,
      );
    }
    const expectedLinuxSigner = config.linuxSigning.signer;
    if (record.linuxSigner !== expectedLinuxSigner) {
      throw new Error(
        `Registered release ${tag} has linuxSigner=${record.linuxSigner ?? "none"}, expected ${expectedLinuxSigner}`,
      );
    }
  }
  if (withoutMac)
    logStage(
      "iPad build not requested. The iPad updater will pick up stable when the Mac is online.",
    );
  const ipadRequested = !withoutMac && (await requestIpadBuild(identity, baseUrl));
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
  if (!withoutMac) await triggerIpadUpdateAfterPublish(tag, baseUrl);
  console.log(`Installed apps are not verified yet. Next: bun run release:verify ${tag}`);
}

if (import.meta.main) {
  const [tag, flag, ...extra] = process.argv.slice(2);
  const withoutMac = flag === "--without-mac";
  if (!tag || (flag !== undefined && !withoutMac) || extra.length)
    throw new Error("Usage: bun run release:publish vX.Y.Z [--without-mac]");
  if (withoutMac ? process.platform !== "linux" : process.platform !== "darwin")
    throw new Error(
      "Publish on macOS, or use --without-mac on Linux to publish Android and Linux only",
    );
  await publish(tag, withoutMac);
}
