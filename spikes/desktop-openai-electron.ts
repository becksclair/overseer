import { spawn } from "node:child_process";
import { buildDesktopArtifacts } from "../scripts/build-desktop.ts";

await buildDesktopArtifacts({ outputRoot: "apps/desktop/dist" });

const child = spawn("electron", ["apps/desktop/dist/main.cjs", "--spike", "--single"], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
});
const stop = () => child.kill("SIGTERM");
process.on("exit", stop);
try {
  const chunks: Buffer[] = [];
  child.stdout?.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  child.stderr?.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  const code = await Promise.race([
    new Promise<number | null>((resolve) => child.once("exit", (exitCode) => resolve(exitCode))),
    new Promise<unknown>((_, reject) =>
      setTimeout(() => reject(new Error("Electron renderer spike timed out")), 45_000),
    ),
  ]);
  const output = Buffer.concat(chunks).toString();
  const json = output
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("{"));
  if (json) console.log(JSON.stringify(JSON.parse(json), null, 2));
  else console.log(output);
  if (code) process.exitCode = 1;
} finally {
  stop();
}
