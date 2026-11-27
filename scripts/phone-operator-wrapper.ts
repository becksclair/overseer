import { chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

/** Install a standalone T3 provider binary with the real Bun and Codex paths resolved. */
export async function installPhoneOperator(out: string, executable = "codex") {
  const codex = Bun.which(executable);
  if (!codex) throw new Error("Codex executable not found; pass --codex <binary>");
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "phone-operator.ts")],
    target: "bun",
    banner: `#!${process.execPath}`,
    define: { "process.env.OVERSEER_WRAPPED_CODEX": JSON.stringify(codex) },
  });
  if (!build.success || !build.outputs[0])
    throw new Error("Could not build phone operator launcher");
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, await build.outputs[0].text());
  await chmod(out, 0o755);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: "string" }, codex: { type: "string" } } });
  const out = values.out ?? join(homedir(), ".local/bin/codex-overseer");
  await installPhoneOperator(out, values.codex);
  console.log(`Wrote ${out}`);
}
