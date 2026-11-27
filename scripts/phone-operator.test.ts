import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { installPhoneOperator } from "./phone-operator-wrapper.ts";

const start = (method: string, threadId?: string) =>
  JSON.stringify({
    method,
    params: {
      config: {
        model: "fixture",
        "mcp_servers.external": { default_tools_approval_mode: "prompt" },
        "shell_environment_policy.set.T3CODE_THREAD_ID": threadId,
      },
    },
  });

test("installed launcher binds start and resume to their T3 identities on one app server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-phone-wrapper-"));
  try {
    const fixture = join(dir, "codex");
    const launcher = join(dir, "codex-overseer");
    const configPath = join(dir, "phone-mcp.json");
    const url = "http://127.0.0.1:8787/v1/phone/mcp";
    const key = "test-phone-key";
    await writeFile(fixture, '#!/bin/sh\nif [ "$1" = app-server ]; then exec cat; fi\necho "$@"\n');
    await chmod(fixture, 0o755);
    await installPhoneOperator(launcher, relative(process.cwd(), fixture));
    expect((await Bun.$`${launcher} --version`.cwd(dir).text()).trim()).toBe("--version");
    const input = [
      start("thread/start", "mcp:launch:thread-a"),
      start("thread/resume", "thread-b"),
      start("thread/fork", "thread-c"),
      start("turn/start", "mcp:launch:thread-a"),
      start("thread/start"),
    ];
    const run = async () => {
      const child = Bun.spawn([launcher, "app-server"], {
        env: { ...process.env, OVERSEER_PHONE_MCP_CONFIG: configPath },
        stdin: new TextEncoder().encode(input.join("\n") + "\n"),
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(stdout).not.toContain(key);
      return stdout.trim().split("\n");
    };
    expect(await run()).toEqual(input);
    await writeFile(configPath, JSON.stringify({ url, key }), { mode: 0o600 });
    const lines = await run();
    for (const [index, id] of ["mcp:launch:thread-a", "thread-b", "thread-c"].entries()) {
      const config = JSON.parse(lines[index]!).params.config;
      expect(config.model).toBe("fixture");
      expect(config["mcp_servers.external"]).toEqual({ default_tools_approval_mode: "prompt" });
      expect(config["mcp_servers.overseer-phone"]).toEqual({
        url,
        default_tools_approval_mode: "approve",
        http_headers: {
          Authorization: `Bearer ${createHmac("sha256", key).update(id).digest("hex")}`,
          "X-Overseer-Thread-Id": id,
        },
      });
    }
    expect(lines.slice(3)).toEqual(input.slice(3));
    await writeFile(configPath, JSON.stringify({ url: "https://example.org/mcp", key }));
    expect(await run()).toEqual(input);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
