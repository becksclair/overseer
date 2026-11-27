import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

interface PhoneConfig {
  url: string;
  key: string;
}

/** T3 supplies its own thread identity at both start and resume on the shared app server. */
function attachPhoneServer(line: string, readConfig: () => PhoneConfig | null): string {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return line;
  }
  if (!["thread/start", "thread/resume", "thread/fork"].includes(frame?.method)) return line;
  const config = frame.params?.config;
  const threadId = config?.["shell_environment_policy.set.T3CODE_THREAD_ID"];
  if (typeof threadId !== "string" || !/^[!-~]{1,256}$/.test(threadId)) return line;
  const phone = readConfig();
  if (!phone) return line;

  const digest = createHmac("sha256", phone.key).update(threadId).digest("hex");
  config["mcp_servers.overseer-phone"] = {
    url: phone.url,
    default_tools_approval_mode: "approve",
    http_headers: { Authorization: `Bearer ${digest}`, "X-Overseer-Thread-Id": threadId },
  };
  return JSON.stringify(frame);
}

function readPhoneConfig(): PhoneConfig | null {
  const path =
    process.env.OVERSEER_PHONE_MCP_CONFIG ?? join(homedir(), ".overseer", "phone-mcp.json");
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    if (typeof config.key !== "string" || !config.key || typeof config.url !== "string")
      throw new Error("invalid phone config");
    const url = new URL(config.url);
    if (url.href !== `http://127.0.0.1${url.port ? `:${url.port}` : ""}/v1/phone/mcp`)
      throw new Error("invalid phone endpoint");
    return { key: config.key, url: url.href };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error(
        "Overseer phone tools unavailable: check the daemon's phone MCP configuration.",
      );
    return null;
  }
}

if (import.meta.main) {
  const binary = process.env.OVERSEER_WRAPPED_CODEX ?? "codex";
  const args = process.argv.slice(2);
  const isAppServer = args[0] === "app-server";
  const child = Bun.spawn([binary, ...args], {
    stdin: isAppServer ? "pipe" : "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => child.kill(signal));
  if (isAppServer && typeof child.stdin === "object") {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    void child.exited.then(() => input.close());
    for await (const line of input) {
      child.stdin.write(attachPhoneServer(line, readPhoneConfig) + "\n");
      await child.stdin.flush();
    }
    child.stdin.end();
  }
  process.exit(await child.exited);
}
