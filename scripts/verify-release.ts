/**
 * Check a published release on real targets: the installed Mac app and its microphone grant, the
 * signed APK on an emulator, and Android's calendar opt-in. Each check passes, fails or is skipped
 * with a reason. Exit status: 0 all passed, 1 a check failed, 2 a check was skipped, 64 refused.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readReleaseConfig } from "./release-config.ts";
import {
  checkCalendarConsent,
  checkReleaseInstall,
  interruption,
  openEmulator,
  RefusedTarget,
  requireEmulatorSerial,
  run,
  Skipped,
} from "./release-emulator.ts";
import { type ReleaseRecord, sha256 } from "./publish-release.ts";

const root = resolve(import.meta.dir, "..");

export type Result = {
  check: string;
  status: "passed" | "failed" | "skipped";
  detail: string;
};

export async function check(name: string, body: () => Promise<string>): Promise<Result> {
  try {
    return { check: name, status: "passed", detail: await body() };
  } catch (error) {
    const status = error instanceof Skipped ? "skipped" : "failed";
    return { check: name, status, detail: (error as Error).message };
  }
}

export function exitStatus(results: Result[]): number {
  if (results.some(({ status }) => status === "failed")) return 1;
  return results.every(({ status }) => status === "passed") ? 0 : 2;
}

/**
 * Reads only. `tccutil list` prints what macOS already decided and never prompts. It answers
 * "denied" for an app without any record too, so the service listing separates those cases.
 */
const MAC_REPORT_SCRIPT = `
bundle=com.heliasar.overseer
found=0
for plist in /Applications/*.app/Contents/Info.plist "$HOME"/Applications/*.app/Contents/Info.plist; do
  [ "$(plutil -extract CFBundleIdentifier raw -o - "$plist" 2>/dev/null)" = "$bundle" ] || continue
  found=$((found + 1))
  app="\${plist%/Contents/Info.plist}"
done
echo "installed=$found"
[ "$found" = 1 ] || exit 0
echo "version=$(plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")"
echo "executable=$(shasum -a 256 "$app/Contents/MacOS/Overseer" | cut -c1-64)"
echo "requirement=$(codesign -dr- "$app" 2>/dev/null)"
codesign --verify --deep --strict "$app" 2>/dev/null
echo "signature=$?"
case "$(tccutil 2>&1)" in
  *"list -s SERVICE -b BUNDLE_ID"*) ;;
  *) echo "grant=unsupported"; exit 0 ;;
esac
answer="$(tccutil list -s Microphone -b "$bundle" 2>&1)"
echo "grant=$? $answer"
tccutil list -s Microphone 2>/dev/null | grep -qx "$bundle"
echo "record=$?"
`;

/** Read this Mac when no host is given on macOS, otherwise the named one over SSH. */
async function readMac(host: string | undefined): Promise<string> {
  if (!host && process.platform !== "darwin") throw new Skipped("no Mac was named with --mac");
  const ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host ?? ""];
  const child = Bun.spawn([...(host ? ssh : []), "sh", "-s"], {
    stdin: new Blob([MAC_REPORT_SCRIPT]),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 120_000,
    signal: interruption.signal,
  });
  const report = await new Response(child.stdout).text();
  if ((await child.exited) === 255) throw new Skipped("the Mac could not be reached over SSH");
  return report;
}

/**
 * The main executable carries the signature that seals every other file in the bundle. Reading the
 * released one needs a large download, so that waits until the cheaper facts match.
 */
export async function judgeMac(
  report: string,
  release: { version: string; requirement: string; executable: () => Promise<string> },
): Promise<string> {
  const lines = report.split("\n").map((line) => line.split("="));
  const mac = Object.fromEntries(lines.map(([key, ...value]) => [key, value.join("=")]));
  if (mac.installed === undefined) throw new Error("The Mac returned no report");
  if (mac.installed === "1" && mac.record === undefined && mac.grant !== "unsupported")
    throw new Error("The Mac did not finish its report");
  if (mac.installed === "0") throw new Error("Overseer is not installed on the Mac");
  if (mac.installed !== "1") throw new Error(`The Mac has ${mac.installed} copies of Overseer`);
  if (mac.version !== release.version)
    throw new Error(
      `The Mac runs ${mac.version}, not ${release.version}. Let the app update itself, then retry`,
    );
  if (mac.signature !== "0") throw new Error("The installed Mac app fails signature verification");
  if (mac.requirement !== release.requirement)
    throw new Error("The installed Mac app is signed by a different identity than the release");
  if (mac.executable !== (await release.executable()))
    throw new Error("The installed Mac app differs from the released bundle");

  if (mac.grant === "0 granted")
    return `${release.version} matches the released bundle and holds the microphone grant`;
  if (mac.grant === "1 denied")
    throw new Error(
      mac.record === "0"
        ? "macOS denies Overseer the microphone"
        : "macOS has no microphone decision for Overseer: it never asked, or the grant was reset",
    );
  throw new Skipped("the bundle matches, but this macOS does not report microphone grants");
}

/** Bun names the host in some of its errors, and the update channel's address is private. */
async function fetchUpdate(url: string, options: RequestInit) {
  return await fetch(url, { ...options, signal: interruption.signal }).catch((error) => {
    throw new Error(`The update channel did not answer (${error.code ?? error.name})`);
  });
}

async function download(url: string, path: string, digest: string) {
  const response = await fetchUpdate(url, { redirect: "error" });
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  await Bun.write(path, response);
  if ((await sha256(Bun.file(path).stream())) !== digest)
    throw new Error("A download differs from its release record");
  return path;
}

const git = (...args: string[]) => run(["git", "-C", root, ...args], 300_000);

/** The signed APK cannot be enrolled offline, so the consent check uses its revision's debug app. */
async function buildDebugApp(commit: string, source: string) {
  await git("cat-file", "-e", `${commit}^{commit}`).catch(() =>
    git("fetch", "--quiet", "--no-tags", "origin", commit),
  );
  await git("worktree", "add", "--detach", source, commit);
  const outputs = join(source, "apps/android/android/app/build/outputs/apk");
  const gradle = `mise exec -- ./apps/android/android/gradlew -p apps/android/android --console=plain
    :app:assembleDebug :app:assembleDebugAndroidTest`;
  const env = { ...process.env, MISE_TRUSTED_CONFIG_PATHS: join(source, "mise.toml") };
  for (const command of ["bun install --frozen-lockfile", "bun run android:sync", gradle]) {
    await run(command.split(/\s+/), 1_200_000, { cwd: source, env });
  }
  return {
    app: join(outputs, "debug/app-debug.apk"),
    test: join(outputs, "androidTest/debug/app-debug-androidTest.apk"),
  };
}

export async function readStableRelease(origin: string, tag: string): Promise<ReleaseRecord> {
  const response = await fetchUpdate(`${origin}/stable/release.json`, { cache: "no-store" });
  if (!response.ok) throw new Error(`Cannot read the stable release: HTTP ${response.status}`);
  const record = (await response.json()) as ReleaseRecord;
  if (record.tag !== tag) throw new Error(`Stable is ${record.tag}, not ${tag}`);
  if (!/^[0-9a-f]{40}$/.test(record.commit)) throw new Error("The release record has no commit");
  return record;
}

async function verify(tag: string, options: { serial?: string; mac?: string }) {
  const { OVERSEER_UPDATES_ORIGIN: origin } = readReleaseConfig("OVERSEER_UPDATES_ORIGIN");
  const record = await readStableRelease(origin, tag);
  const version = tag.slice(1);
  const names = {
    zip: `Overseer-${version}-mac-${record.arch}.zip`,
    apk: `Overseer-${version}.apk`,
  };
  await mkdir(join(root, "dist"), { recursive: true });
  const work = await mkdtemp(join(root, "dist/verify-release-"));
  const source = join(work, "source");
  let cleaned: Promise<void> | undefined;
  /** Once: an interrupted run gets here twice, and on macOS two removals of a folder can collide. */
  const cleanUp = () =>
    (cleaned ??= (async () => {
      await run(["git", "-C", root, "worktree", "remove", "--force", source], 300_000, {
        signal: undefined,
      }).catch(() => undefined);
      await rm(work, { recursive: true, force: true });
    })());
  for (const [signal, status] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    process.once(signal, async () => {
      interruption.abort();
      await cleanUp();
      process.exit(status);
    });

  const fetchFile = (name: string) =>
    download(`${origin}/releases/${tag}/${name}`, join(work, name), record.files[name]!);

  const releasedExecutable = async () => {
    const zip = await fetchFile(names.zip);
    const main = Bun.spawn(["unzip", "-p", zip, "Overseer.app/Contents/MacOS/Overseer"], {
      signal: interruption.signal,
    });
    const digest = await sha256(main.stdout);
    if ((await main.exited) !== 0) throw new Error("Cannot read the released Mac bundle");
    return digest;
  };

  const started = performance.now();
  const report = async (name: string, body: () => Promise<string>) => {
    const result = await check(name, body);
    const seconds = Math.round((performance.now() - started) / 1000);
    if (interruption.signal.aborted) return result;
    console.log(`${result.status.toUpperCase().padEnd(8)} ${name}: ${result.detail} [${seconds}s]`);
    return result;
  };
  try {
    const mac = report("Mac microphone grant", async () => {
      if (record.macTag)
        throw new Skipped(`${tag} has no new Mac build. The Mac feed remains on ${record.macTag}`);
      const release = {
        version,
        requirement: record.macRequirement,
        executable: releasedExecutable,
      };
      return judgeMac(await readMac(options.mac), release);
    });

    // Both Android checks share one emulator, so only their preparation overlaps.
    const emulator = options.serial
      ? openEmulator(options.serial)
      : Promise.reject(new Skipped("no emulator was named with --serial"));
    const apk = emulator.then(() => fetchFile(names.apk));
    const debug = emulator.then(() => buildDebugApp(record.commit, source));
    for (const pending of [apk, debug]) pending.catch(() => undefined);
    const install = await report("Android release install", async () => {
      const release = { version, sha256: record.files[names.apk]! };
      return checkReleaseInstall(await emulator, await apk, release);
    });
    const calendar = await report("Android calendar consent", async () =>
      checkCalendarConsent(await emulator, await debug),
    );

    return [await mac, install, calendar];
  } finally {
    await cleanUp();
  }
}

const USAGE = "Usage: bun run release:verify vX.Y.Z [--serial emulator-NNNN] [--mac SSH_HOST]";

function readArguments() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: { serial: { type: "string" }, mac: { type: "string" } },
    });
  } catch {
    throw new RefusedTarget(USAGE);
  }
  const { values, positionals } = parsed;
  const [tag = "", ...extra] = positionals;
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || extra.length) throw new RefusedTarget(USAGE);
  if (values.mac !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values.mac))
    throw new RefusedTarget(USAGE);
  if (values.serial !== undefined) requireEmulatorSerial(values.serial);
  return { tag, targets: values };
}

if (import.meta.main) {
  try {
    const { tag, targets } = readArguments();
    const results = await verify(tag, targets);
    const count = (status: Result["status"]) => results.filter((r) => r.status === status).length;
    console.log(
      `${tag}: ${count("passed")} of ${results.length} passed, ${count("failed")} failed, ${count("skipped")} skipped`,
    );
    process.exitCode = exitStatus(results);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = error instanceof RefusedTarget ? 64 : 1;
  }
}
