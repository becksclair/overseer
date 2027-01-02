/**
 * Build and sign Overseer.app for macOS.
 *
 * Assembles the app from Electron's own macOS bundle plus the built desktop payload, sets its
 * identity (name, bundle id, version, icon, microphone and camera usage text), and signs it. Signing uses
 * OVERSEER_MAC_SIGNING_IDENTITY when set, else the keychain's first "Developer ID Application" or,
 * failing that, "Apple Development" (free account) identity, else an ad-hoc signature. A real
 * identity keeps macOS privacy grants such as microphone access across rebuilds; ad-hoc does not.
 *
 * --publishable enables the release feed and requires a persistent signing identity and
 * OVERSEER_UPDATES_ORIGIN from ~/.overseer/release.env or the environment. On Svartal it selects
 * the dedicated personal release keychain by default.
 *
 * Before it reports success, it extracts the ZIP it built into a temporary directory and checks the
 * helper there boots and serves offline (see smoke-offline-startup.ts). Until then the ZIP has an
 * `.unverified` suffix; if the helper cannot pass, it is removed and the build fails.
 *
 * Usage: bun run release:mac [--publishable] [--output dist/mac]
 */
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildDesktopArtifacts } from "./build-desktop.ts";
import { readReleaseConfig } from "./release-config.ts";

const projectRoot = resolve(import.meta.dir, "..");
const BUNDLE_ID = "com.heliasar.overseer";
const MICROPHONE_USAGE = "Overseer listens to you while a voice session is running.";
const CAMERA_USAGE = "Overseer shows Kate your camera while you have it turned on during a call.";

function run(command: string[], options: { quiet?: boolean } = {}): string {
  const result = Bun.spawnSync(command, {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success)
    throw new Error(
      `${command.join(" ")} failed (${result.exitCode}): ${result.stderr.toString().trim()}`,
    );
  const output = result.stdout.toString();
  if (!options.quiet && output.trim()) console.log(output.trim());
  return output;
}

async function runAsync(command: string[], options: { quiet?: boolean } = {}): Promise<string> {
  const child = Bun.spawn(command, {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0)
    throw new Error(`${command.join(" ")} failed (${exitCode}): ${stderr.trim()}`);
  if (!options.quiet && stdout.trim()) console.log(stdout.trim());
  return stdout;
}

async function awaitBoth<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  const [firstResult, secondResult] = await Promise.allSettled([first, second]);
  if (firstResult.status === "rejected") throw firstResult.reason;
  if (secondResult.status === "rejected") throw secondResult.reason;
  return [firstResult.value, secondResult.value];
}

/** Pick the signing identity: explicit, else a keychain code-signing identity, else ad-hoc. */
export function chooseSigningIdentity(
  explicit: string | undefined,
  identities: string,
): { identity: string; label: string } {
  if (explicit) return { identity: explicit, label: explicit };
  for (const kind of ["Developer ID Application", "Apple Development"]) {
    // Sign by fingerprint, so a renewed certificate with the same name is never ambiguous.
    const match = identities.match(new RegExp(`\\b([0-9A-F]{40}) "(${kind}: [^"]+)"`));
    if (match?.[1] && match[2]) return { identity: match[1], label: match[2] };
  }
  return { identity: "-", label: "ad-hoc (no code-signing identity in the keychain)" };
}

async function electronApp(): Promise<string> {
  const electron = (await import(
    resolve(projectRoot, "apps/desktop/node_modules/electron/index.js")
  )) as { default: string };
  // index.js resolves to .../Electron.app/Contents/MacOS/Electron and downloads it if missing.
  return resolve(electron.default, "../../..");
}

async function writeIcon(appRoot: string): Promise<void> {
  const iconset = join(appRoot, "..", "Overseer.iconset");
  await rm(iconset, { recursive: true, force: true });
  await mkdir(iconset);
  const source = join(appRoot, "Contents/Resources/app/dist/dock-icon.png");
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = size * scale;
      const name = scale === 1 ? `icon_${size}x${size}.png` : `icon_${size}x${size}@2x.png`;
      run(["sips", "-z", String(pixels), String(pixels), source, "--out", join(iconset, name)], {
        quiet: true,
      });
    }
  }
  run(["iconutil", "-c", "icns", iconset, "-o", join(appRoot, "Contents/Resources/overseer.icns")]);
  await rm(iconset, { recursive: true, force: true });
}

/**
 * How overseerd is compiled: ahead of time to machine code, so it starts without parsing or warming
 * up. Loading code from disk stays on for the `sharp` that Sky CUA installs (see image-fit.ts).
 */
export const DAEMON_COMPILE_FLAGS = [
  "--compile",
  "--aot",
  "--aot-allow-code-from-disk",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];

/** Compile overseerd and copy its shipped assets into an app bundle's Contents directory. */
export async function buildBundledDaemon(contents: string, desktopEval = false): Promise<string> {
  // Bun versions without ahead-of-time compilation ignore its flags and build something else.
  const { packageManager } = await Bun.file(join(projectRoot, "package.json")).json();
  if (packageManager !== `bun@${Bun.version}`)
    throw new Error(`Build with the pinned ${packageManager}, not ${Bun.version}`);

  const executable = join(contents, "Helpers/overseerd");
  await mkdir(dirname(executable), { recursive: true });
  await runAsync([
    process.execPath,
    "--no-env-file",
    "build",
    ...DAEMON_COMPILE_FLAGS,
    ...(desktopEval ? ["--feature", "DESKTOP_COMPARISON"] : []),
    "--root",
    ".",
    "--outfile",
    executable,
    "apps/control/src/main.ts",
    "packages/brain-operator/src/codemode-worker.ts",
    "apps/control/src/picture-worker.ts",
  ]);

  // Only these shipped assets belong in a release. Operator workspaces and credentials are local.
  const assets: Array<[string, string]> = [
    [".agents/skills/music-playback/SKILL.md", "skills/music-playback/SKILL.md"],
    ["packages/t3-operator/skills/kate-learn/SKILL.md", "skills/kate-learn/SKILL.md"],
  ];
  const personasRoot = join(projectRoot, "packages/personas/personas");
  const personas = (await readdir(personasRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right));
  for (const persona of personas)
    for (const name of ["persona.json", "live.md", "operator.md"])
      assets.push([`packages/personas/personas/${persona}/${name}`, `personas/${persona}/${name}`]);
  for (const [source, destination] of assets) {
    const target = join(contents, "Resources/overseerd", destination);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(projectRoot, source), target);
  }
  // Bundled portable plugins (for example skyphone) are discovered from Resources/overseerd/plugins.
  const bundledPlugins = join(contents, "Resources/overseerd/plugins");
  await rm(bundledPlugins, { recursive: true, force: true });
  await cp(join(projectRoot, "apps/control/plugins"), bundledPlugins, { recursive: true });
  return executable;
}

/**
 * Extracts `archive` into a fresh temporary directory and runs the offline startup check on the
 * overseerd inside it, the helper clients will download, with its shipped resources. If the check
 * fails the archive is removed; the temporary directory is removed either way.
 */
export async function verifyArchivedHelper(
  archive: string,
  // Loaded on use, so neither script imports the other at load time.
  check: (mode: string, command: string[]) => Promise<void> = async (mode, command) =>
    (await import("./smoke-offline-startup.ts")).smoke(mode, command),
  extract: (archive: string, into: string) => void = (from, into) =>
    void run(["ditto", "-x", "-k", from, into], { quiet: true }),
): Promise<void> {
  const extracted = await mkdtemp(join(tmpdir(), "overseer-archived-helper-"));
  try {
    extract(archive, extracted);
    await check("archived helper", [join(extracted, "Overseer.app/Contents/Helpers/overseerd")]);
  } catch (error) {
    await rm(archive, { force: true });
    throw new Error(`The archived overseerd failed its startup check; removed ${archive}`, {
      cause: error,
    });
  } finally {
    await rm(extracted, { recursive: true, force: true });
  }
}

export async function buildMacApp(
  outputRoot: string,
  publishable = false,
  desktopEval = false,
): Promise<string> {
  if (desktopEval && publishable) throw new Error("A desktop evaluation build cannot be published");
  if (process.platform !== "darwin") throw new Error("Overseer.app can only be built on macOS");
  const updatesOrigin = publishable
    ? readReleaseConfig("OVERSEER_UPDATES_ORIGIN").OVERSEER_UPDATES_ORIGIN
    : "";
  const signingDirectory = join(homedir(), "Library/Application Support/Overseer Release Signing");
  const personalKeychain = join(signingDirectory, "signing.keychain-db");
  const explicit = process.env.OVERSEER_MAC_SIGNING_IDENTITY;
  const keychain =
    process.env.OVERSEER_MAC_SIGNING_KEYCHAIN ??
    (publishable && !explicit ? personalKeychain : undefined);
  if (keychain === personalKeychain) {
    const password = (await readFile(join(signingDirectory, "unlock"), "utf8")).trimEnd();
    // The provisioned unlock token is hex. Send it over stdin, never in argv or build logs.
    if (!/^[0-9a-f]+$/i.test(password)) throw new Error("Invalid Overseer release unlock token");
    const unlocked = Bun.spawnSync(["security", "-i"], {
      stdin: Buffer.from(`unlock-keychain -p ${password} ${JSON.stringify(personalKeychain)}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!unlocked.success) throw new Error("Unable to unlock the Overseer release keychain");
  }
  const { identity, label } = chooseSigningIdentity(
    explicit ?? (publishable ? "Overseer Personal Release" : undefined),
    run(["security", "find-identity", "-v", "-p", "codesigning"], { quiet: true }),
  );
  if (publishable && (!identity.trim() || identity === "-"))
    throw new Error("Publishing requires a persistent code-signing identity");
  const version = (
    JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
  const appRoot = join(outputRoot, "Overseer.app");
  await rm(appRoot, { recursive: true, force: true });
  await mkdir(outputRoot, { recursive: true });
  // ditto keeps the framework symlinks and extended attributes intact.
  run(["ditto", await electronApp(), appRoot]);

  // Desktop payload writes to Contents/Resources/app/dist while the daemon writes to
  // Contents/Helpers/overseerd and Contents/Resources/overseerd, so both builds run concurrently.
  const payload = join(appRoot, "Contents/Resources/app");
  const contents = join(appRoot, "Contents");
  const helpers = join(contents, "Helpers");
  await mkdir(payload, { recursive: true });
  const [, daemon] = await awaitBoth(
    buildDesktopArtifacts({ outputRoot: join(payload, "dist"), updatesOrigin }),
    buildBundledDaemon(contents, desktopEval),
  );
  for (const page of ["renderer.html", "bubble.html"])
    await cp(join(projectRoot, "apps/desktop", page), join(payload, page));
  await writeFile(
    join(payload, "package.json"),
    `${JSON.stringify({ name: "overseer", productName: "Overseer", version, main: "dist/main.cjs" }, null, 2)}\n`,
  );

  // Identity: rename the executable and set what macOS shows and asks permission for.
  if (desktopEval)
    await writeFile(join(contents, "Resources/overseerd/desktop-eval"), "synthetic-only\n", {
      flag: "wx",
    });
  await rename(
    join(payload, "dist", "Overseer Location.app"),
    join(helpers, "Overseer Location.app"),
  );
  await rename(
    join(payload, "dist", "overseer-snapshot"),
    join(contents, "MacOS/overseer-snapshot"),
  );
  run(["mv", join(contents, "MacOS/Electron"), join(contents, "MacOS/Overseer")]);
  await writeIcon(appRoot);
  const plist = join(contents, "Info.plist");
  for (const [key, value] of [
    ["CFBundleExecutable", "Overseer"],
    ["CFBundleName", "Overseer"],
    ["CFBundleDisplayName", "Overseer"],
    ["CFBundleIdentifier", BUNDLE_ID],
    ["CFBundleShortVersionString", version],
    ["CFBundleVersion", version],
    ["CFBundleIconFile", "overseer.icns"],
    ["NSMicrophoneUsageDescription", MICROPHONE_USAGE],
    ["NSCameraUsageDescription", CAMERA_USAGE],
    [
      "NSLocationUsageDescription",
      "Overseer uses your location when you ask for nearby places or directions.",
    ],
    [
      "NSLocationWhenInUseUsageDescription",
      "Overseer uses your location when you ask for nearby places or directions.",
    ],
  ] as const)
    run(["plutil", "-replace", key, "-string", value, plist], { quiet: true });
  await rm(join(contents, "Resources/electron.icns"), { force: true });

  console.log(`Signing with ${label}`);
  run(
    [
      "codesign",
      "--force",
      "--deep",
      ...(keychain ? ["--keychain", keychain] : []),
      "--sign",
      identity,
      appRoot,
    ],
    { quiet: true },
  );
  run(["codesign", "--verify", "--deep", "--strict", appRoot], { quiet: true });
  if (run([daemon, "--version"], { quiet: true }).trim() !== `overseerd ${version}`)
    throw new Error("Bundled overseerd version does not match the app");

  const archive = join(outputRoot, `Overseer-${version}-mac-${process.arch}.zip`);
  await rm(archive, { force: true });
  // The ZIP takes its release name only once its helper has passed.
  const unverified = `${archive}.unverified`;
  await rm(unverified, { force: true });
  run(["ditto", "-c", "-k", "--keepParent", appRoot, unverified]);
  await verifyArchivedHelper(unverified);
  await rename(unverified, archive);
  console.log(`Built ${appRoot}\nArchived ${archive}`);
  return appRoot;
}

if (import.meta.main) {
  const index = process.argv.indexOf("--output");
  const output = index >= 0 ? process.argv[index + 1] : undefined;
  await buildMacApp(
    resolve(projectRoot, output ?? "dist/mac"),
    process.argv.includes("--publishable"),
    process.argv.includes("--desktop-eval"),
  );
}
