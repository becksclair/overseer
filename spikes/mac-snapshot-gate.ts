/**
 * Phase 0 Gate 0.2 spike:
 * Verifies standalone macOS snapshot/AX helper compilation and runtime, release code-signing
 * stability across consecutive `buildMacApp` builds (designated requirement + strict deep
 * verification), and TCC permission preflight reporting. The probe runs unbundled from a temp dir,
 * so its TCC answers reflect the launching process, not Overseer.app.
 *
 * Usage: bun run spikes/mac-snapshot-gate.ts [--publishable]
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildMacApp } from "../scripts/build-mac-app.ts";

const SWIFT_PROBE_SOURCE = `
import ApplicationServices
import AppKit
import CoreGraphics
import Foundation

struct ProbeOutput: Encodable {
    let screenCaptureGranted: Bool
    let accessibilityGranted: Bool
    let bundleIdentifier: String?
    let frontmostPid: Int32?
    let frontmostApp: String?
    let visibleLayer0Windows: Int
}

let front = NSWorkspace.shared.frontmostApplication
let rawList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let layer0 = rawList.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
let payload = ProbeOutput(
    screenCaptureGranted: CGPreflightScreenCaptureAccess(),
    accessibilityGranted: AXIsProcessTrusted(),
    bundleIdentifier: Bundle.main.bundleIdentifier,
    frontmostPid: front?.processIdentifier,
    frontmostApp: front?.localizedName,
    visibleLayer0Windows: layer0.count
)
let data = try JSONEncoder().encode(payload)
FileHandle.standardOutput.write(data)
`;

function run(command: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: result.success,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

async function main(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Gate 0.2 requires macOS");
  const publishable = process.argv.includes("--publishable");
  const work = await mkdtemp(join(tmpdir(), "overseer-mac-gate-"));
  try {
    const swiftSrc = join(work, "SnapShotProbe.swift");
    const swiftBin = join(work, "overseer-snapshot-probe");
    await writeFile(swiftSrc, SWIFT_PROBE_SOURCE, "utf8");
    const compileStart = performance.now();
    const compiled = run(
      [
        "xcrun",
        "swiftc",
        "-O",
        "-target",
        `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13.0`,
        swiftSrc,
        "-o",
        swiftBin,
      ],
      work,
    );
    const compileMs = Math.round(performance.now() - compileStart);
    if (!compiled.ok) throw new Error(`swiftc failed: ${compiled.stderr}`);

    const probeStart = performance.now();
    const probed = run([swiftBin], work);
    const probeMs = Math.round(performance.now() - probeStart);
    if (!probed.ok) throw new Error(`probe failed: ${probed.stderr}`);

    const out1 = join(work, "build-1");
    const out2 = join(work, "build-2");
    const app1 = await buildMacApp(out1, publishable);
    const app2 = await buildMacApp(out2, publishable);
    const dr1 = run(["codesign", "-dr", "-", app1], work);
    const dr2 = run(["codesign", "-dr", "-", app2], work);
    const verify1 = run(["codesign", "--verify", "--deep", "--strict", app1], work);
    const verify2 = run(["codesign", "--verify", "--deep", "--strict", app2], work);
    const info1 = run(["codesign", "-dv", "--verbose=2", app1], work);

    const summary = {
      publishable,
      swiftCompileMs: compileMs,
      swiftProbeMs: probeMs,
      probeOutput: JSON.parse(probed.stdout) as Record<string, unknown>,
      designatedRequirementMatch: dr1.ok && dr2.ok && dr1.stdout === dr2.stdout,
      designatedRequirement: dr1.stdout,
      strictVerify1: verify1.ok,
      strictVerify2: verify2.ok,
      signatureAuthorities: info1.stderr
        .split("\n")
        .filter(
          (line) =>
            line.startsWith("Authority=") ||
            line.startsWith("Signature=") ||
            line.startsWith("Identifier="),
        ),
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await rm(resolve(work), { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
