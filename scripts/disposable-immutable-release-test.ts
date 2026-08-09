import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifyImmutableReleaseReadback } from "./release-candidate-contract.ts";

function gpg(homedir: string, args: string[]): void {
  const result = Bun.spawnSync(["gpg", "--batch", "--no-options", "--homedir", homedir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success)
    throw new Error(`gpg fixture command failed: ${result.stderr.toString().trim()}`);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function runDisposableImmutableReleaseTest(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "overseer-release-disposable-"));
  const homedir = join(root, "gpg");
  const source = join(root, "source");
  const readback = join(root, "readback");
  try {
    await mkdir(homedir, { recursive: true, mode: 0o700 });
    await mkdir(source);
    await mkdir(readback);
    await writeFile(
      join(root, "key-params"),
      "Key-Type: RSA\nKey-Length: 2048\nName-Real: Disposable Release\nName-Email: disposable-release@example.invalid\nExpire-Date: 0\n%no-protection\n%commit\n",
    );
    gpg(homedir, ["--generate-key", join(root, "key-params")]);
    const publicKeyResult = Bun.spawnSync(
      [
        "gpg",
        "--batch",
        "--no-options",
        "--homedir",
        homedir,
        "--armor",
        "--export",
        "disposable-release@example.invalid",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (!publicKeyResult.success) throw new Error(publicKeyResult.stderr.toString());
    const publicKey = publicKeyResult.stdout;
    await writeFile(join(source, "overseer-release-key.asc"), publicKey);
    await cp(join(source, "overseer-release-key.asc"), join(readback, "overseer-release-key.asc"));
    const bytes = Buffer.from("same immutable bytes\n");
    await writeFile(join(source, "payload-a"), bytes);
    await writeFile(join(source, "payload-b"), bytes);
    const fakeTime = Math.floor(Date.now() / 1000) + 1;
    for (const [target, signatureTime] of [
      ["payload-a", fakeTime],
      ["payload-b", fakeTime + 1],
    ] as const) {
      gpg(homedir, [
        "--faked-system-time",
        String(signatureTime),
        "--armor",
        "--detach-sign",
        "--local-user",
        "disposable-release@example.invalid",
        "--output",
        join(source, `${target}.asc`),
        join(source, target),
      ]);
      await cp(join(source, target), join(readback, target));
      await cp(join(source, `${target}.asc`), join(readback, `${target}.asc`));
    }
    const signatureA = await readFile(join(source, "payload-a.asc"));
    const signatureB = await readFile(join(source, "payload-b.asc"));
    if (sha256(signatureA) === sha256(signatureB))
      throw new Error("disposable signatures unexpectedly have identical bytes");
    await verifyImmutableReleaseReadback({
      sourceDir: source,
      readbackDir: readback,
      publicKeyPath: join(source, "overseer-release-key.asc"),
    });

    await writeFile(join(readback, "payload-b"), "different immutable bytes\n");
    let rejected = false;
    try {
      await verifyImmutableReleaseReadback({
        sourceDir: source,
        readbackDir: readback,
        publicKeyPath: join(source, "overseer-release-key.asc"),
      });
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error("signature or target mutation was accepted");
    await cp(join(source, "payload-b"), join(readback, "payload-b"));
    await writeFile(join(readback, "overseer-release-key.asc"), `${publicKey}\n`);
    rejected = false;
    try {
      await verifyImmutableReleaseReadback({
        sourceDir: source,
        readbackDir: readback,
        publicKeyPath: join(source, "overseer-release-key.asc"),
      });
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error("armored public-key byte mutation was accepted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runDisposableImmutableReleaseTest()
    .then(() => process.stdout.write("disposable immutable release test passed\n"))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
