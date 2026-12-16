import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { socketPeer, stopGuestService, verifySkyPackage, verifySkyService } from "./sky-cua.ts";

const sha = (data: string) => createHash("sha256").update(data).digest("hex");

test("client and service launchers cannot substitute a stale binary behind a verified manifest", async () => {
  const root = mkdtempSync("/tmp/ov-distribution-");
  try {
    mkdirSync(join(root, "bin/runtimes/darwin-arm64"), { recursive: true });
    const client = join(root, "bin/sky-cua-client");
    const binary = "bin/runtimes/darwin-arm64/sky-cua-client";
    const manifest = JSON.stringify({
      product: "sky-cua",
      version: "0.12.14",
      target: "darwin-arm64",
      schema_version: 1,
      sha256: {
        "bin/sky-cua-client": sha("launcher"),
        "bin/sky-cua-service": sha("service"),
        [binary]: sha("latest"),
      },
    });
    writeFileSync(client, "launcher");
    writeFileSync(join(root, "bin/sky-cua-service"), "service");
    writeFileSync(join(root, binary), "older");
    writeFileSync(join(root, "RELEASE.json"), manifest);
    await expect(verifySkyPackage(client, sha("other"))).rejects.toThrow("distribution");
    await expect(verifySkyPackage(client, sha(manifest))).rejects.toThrow("differs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")(
  "bind release identity and Mac capabilities to the process behind this socket",
  async () => {
    const directory = mkdtempSync("/tmp/ov-peer-");
    const path = join(directory, "service.sock");
    const capabilities = [
      "appshot_capture.v1",
      "mac.appshot",
      "mac.list_windows",
      "mac.press",
      "mac.perform_action",
      "mac.set_value",
      "mac.drag",
      "turn.cancel",
    ];
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", () =>
        socket.end(
          JSON.stringify({
            ok: true,
            type: "health",
            service_socket: path,
            protocol_version: 1,
            service_version: "0.1.0",
            capabilities,
            private: "never retain",
          }) + "\n",
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const peer = socketPeer(path);
      expect(peer.path).toBe(realpathSync(process.execPath));
      expect(peer.pid).toBe(process.pid);
      expect(peer.cdHash).toMatch(/^[a-f0-9]{40}$/u);
      const identity = {
        version: "test",
        target: "darwin-arm64" as const,
        manifestSha256: "test",
        serviceSha256: "service",
        clientSha256: "client",
        cdHash: peer.cdHash,
      };
      const pkg = { servicePath: peer.path, identity };
      await expect(verifySkyService(path, { ...pkg, servicePath: "wrong" })).rejects.toThrow(
        "peer",
      );
      await expect(
        verifySkyService(path, { ...pkg, identity: { ...identity, cdHash: "other" } }),
      ).rejects.toThrow("peer");
      const verified = await verifySkyService(path, pkg);
      expect(verified.receipt).toEqual({
        ...identity,
        pid: peer.pid,
        generation: peer.generation,
        capabilities,
      });
      verified.recheck();
      await expect(stopGuestService(verified, directory)).rejects.toThrow("private");
      capabilities.pop();
      await expect(verifySkyService(path, pkg)).rejects.toThrow("capabilities");
      server.close();
      expect(() => verified.recheck()).toThrow("peer");
    } finally {
      if (server.listening) server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "end a verified private service before removing the harness home",
  async () => {
    const home = mkdtempSync("/private/tmp/ovj-");
    const path = join(home, ".cache/sky-cua/service.sock");
    mkdirSync(join(home, ".cache/sky-cua"), { recursive: true });
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
        require("node:net").createServer(s => {
          s.on("error", () => {});
          s.on("data", () => s.end(JSON.stringify({
            type: "health", protocol_version: 1, ok: true, service_socket: process.env.TEST_SOCKET,
            capabilities: ["appshot_capture.v1", "mac.appshot", "mac.list_windows",
              "mac.press", "mac.perform_action", "mac.set_value", "mac.drag", "turn.cancel"],
          }) + "\\n"));
        }).listen(process.env.TEST_SOCKET, () => process.stdout.write("ready"));
      `,
      ],
      { env: { TEST_SOCKET: path }, stdout: "pipe", stderr: "ignore" },
    );
    try {
      expect((await child.stdout.getReader().read()).done).toBe(false);
      const peer = socketPeer(path);
      const verified = await verifySkyService(path, {
        servicePath: peer.path,
        identity: {
          target: "darwin-arm64",
          version: "test",
          manifestSha256: "test",
          clientSha256: "client",
          serviceSha256: "service",
          cdHash: peer.cdHash,
        },
      });
      await expect(stopGuestService(verified, home + "other")).rejects.toThrow("private");
      await expect(
        stopGuestService(
          {
            ...verified,
            recheck() {
              throw new Error("peer");
            },
          },
          home,
        ),
      ).rejects.toThrow("peer");
      expect(child.exitCode).toBeNull();
      await stopGuestService(verified, home);
      await child.exited;
      expect(child.signalCode).toBe("SIGTERM");
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await child.exited;
      rmSync(home, { recursive: true, force: true });
    }
  },
);
