import { $ } from "bun";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import {
  inspectAndroidReleaseIdentity,
  type AndroidReleaseIdentity,
} from "./android-release-version";
import { defaultConfigPath } from "./ipad-updater";
import { readOptionalReleaseConfig, readReleaseConfig } from "./release-config";

const root = resolve(import.meta.dir, "..");
const arch = process.arch;
type PublishConfig = { baseUrl: string; sshHost: string; remoteRoot: string };
type ReleaseRecord = {
  tag: string;
  commit: string;
  arch: string;
  macRequirement: string;
  androidSigner: string;
  files: Record<string, string>;
};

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

async function sha256(stream: ReadableStream<Uint8Array>) {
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

async function build({ baseUrl }: PublishConfig, identity: AndroidReleaseIdentity) {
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
  const zipName = `Overseer-${versionName}-mac-${arch}.zip`;
  await copyFile(join(mac, zipName), join(files, zipName));

  const record: ReleaseRecord = {
    tag: releaseTag,
    commit: sourceCommit,
    arch,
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
  const feeds = {
    [`mac-${arch}.json`]: {
      currentRelease: versionName,
      releases: [{ version: versionName, updateTo }],
    },
    "android.json": { versionName, versionCode, url: url(apkName), sha256: record.files[apkName] },
  };
  for (const [name, value] of Object.entries(feeds)) {
    await Bun.write(join(files, name), JSON.stringify(value) + "\n");
    record.files[name] = await digest(name);
  }
  await Bun.write(join(files, "release.json"), JSON.stringify(record) + "\n");
  return { files, record };
}

async function publish(tag: string) {
  const {
    OVERSEER_UPDATES_ORIGIN: baseUrl,
    OVERSEER_UPDATES_SSH_HOST: sshHost,
    OVERSEER_UPDATES_REMOTE_ROOT: remoteRoot,
  } = readReleaseConfig(
    "OVERSEER_UPDATES_ORIGIN",
    "OVERSEER_UPDATES_SSH_HOST",
    "OVERSEER_UPDATES_REMOTE_ROOT",
  );
  const config: PublishConfig = { baseUrl, sshHost, remoteRoot };
  const head = (await $`git rev-parse HEAD`.cwd(root).quiet()).text().trim();
  const args = ["--release-tag", tag, "--source-commit", head];
  const identity = await inspectAndroidReleaseIdentity(args);
  let record: ReleaseRecord | null = JSON.parse(await channel(config, "inspect", identity));
  if (!record) {
    const built = await build(config, identity);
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
  }
  for (const [name, digest] of Object.entries(record.files)) {
    const url = `${baseUrl}/releases/${tag}/${name}`;
    const response = await fetch(url, { redirect: "error", cache: "no-store" });
    if (response.status !== 200 || !response.body || (await sha256(response.body)) !== digest)
      throw new Error(`HTTPS download failed verification: ${url}`);
  }
  await channel(config, "activate", identity);
  console.log(`Published ${tag} at ${baseUrl}/stable/`);
  if (process.env.OVERSEER_SKIP_IPAD_UPDATE !== "1" && existsSync(defaultConfigPath())) {
    const sync = await $`bun run scripts/ipad-updater.ts --target-tag ${tag}`
      .cwd(root)
      .env({ ...process.env, OVERSEER_UPDATES_ORIGIN: baseUrl })
      .nothrow();
    if (sync.exitCode !== 0) {
      console.log(
        `iPad update for ${tag} deferred; the Svartal LaunchAgent will retry automatically.`,
      );
    }
  }
}

if (import.meta.main) {
  const [tag, ...extra] = process.argv.slice(2);
  if (!tag || extra.length) throw new Error("Usage: bun run release:publish vX.Y.Z");
  await publish(tag);
}
