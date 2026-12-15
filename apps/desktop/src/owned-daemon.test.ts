import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownedControlTokenPath, startOwnedDaemon, type OwnedDaemon } from "./owned-daemon.ts";

let temporary: string;
let daemon: OwnedDaemon | undefined;

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

async function startFixture(
  body: string,
  options: {
    environment?: NodeJS.ProcessEnv;
    onUnexpectedExit?: (message: string) => void;
  } = {},
) {
  temporary = await mkdtemp(join(tmpdir(), "overseer-owned-daemon-"));
  const executable = join(temporary, "overseerd");
  const directory = join(temporary, "config");
  await writeFile(executable, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
  daemon = startOwnedDaemon({
    executable,
    directory,
    environment: { PATH: process.env.PATH, ...options.environment },
    onUnexpectedExit:
      options.onUnexpectedExit ??
      (() => {
        throw new Error("Unexpected exit");
      }),
  });
  return { service: daemon, directory };
}

test("starts the bundled executable with its own working directory, route and lifetime pipe", async () => {
  const { service, directory } = await startFixture(
    `
    const fs = require("node:fs");
    fs.writeFileSync("args", JSON.stringify(process.argv.slice(2)));
    fs.writeFileSync("instance", process.env.OVERSEER_DESKTOP_INSTANCE);
    process.stdin.resume().once("end", () => fs.writeFileSync("stopped", "EOF"));
    process.stdout.write("overseerd listening on ");
    setImmediate(() => console.log("127.0.0.1:" + process.env.OVERSEER_PORT));
  `,
    {
      environment: {
        OVERSEER_CONTROL_URL: "ws://localhost:28787/v1/control",
        OVERSEER_DESKTOP_INSTANCE: "inherited",
      },
    },
  );
  expect(await service.ready).toBe(28787);
  expect(service.desktopInstance).not.toBe("inherited");
  expect(await readFile(join(directory, "instance"), "utf8")).toBe(service.desktopInstance);
  expect(await readFile(join(directory, "args"), "utf8")).toBe('["--desktop-owned"]');
  await Promise.all([service.stop(), service.stop()]);
  expect(await readFile(join(directory, "stopped"), "utf8")).toBe("EOF");
});

test("leaves an unrelated listener running and reports the bind conflict", async () => {
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  try {
    const address = other.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const { service } = await startFixture(
      `
      require("node:net").createServer().once("error", error => {
        console.error(error.code);
        process.exitCode = 1;
      }).listen(Number(process.env.OVERSEER_PORT), "127.0.0.1");
    `,
      { environment: { OVERSEER_PORT: String(address.port) } },
    );
    await expect(service.ready).rejects.toThrow("control port is already in use");
    await service.stop();
    expect(other.listening).toBe(true);
  } finally {
    await new Promise<void>((resolve) => other.close(() => resolve()));
  }
});

test("detects a daemon that stops after becoming ready", async () => {
  let report!: (message: string) => void;
  const message = new Promise<string>((resolve) => {
    report = resolve;
  });
  const { service, directory } = await startFixture(
    `const fs = require("node:fs");
    setInterval(() => { if (fs.existsSync("crash")) process.exit(12); }, 10);
    console.log("overseerd listening on 127.0.0.1:12345");`,
    { onUnexpectedExit: report },
  );
  expect(await service.ready).toBe(12345);
  await writeFile(join(directory, "crash"), "");
  expect(await message).toContain("code 12");
});

test("uses the token file published for the owned port", () => {
  expect(ownedControlTokenPath("/config", 8787)).toBe("/config/control-token");
  expect(ownedControlTokenPath("/config", 18787)).toBe("/config/control-token-18787");
});
