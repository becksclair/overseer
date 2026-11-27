import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_CONTROL_PORT } from "./control-token.ts";

export async function phoneOperatorAccess(
  port: number,
  path = process.env.OVERSEER_PHONE_MCP_CONFIG ??
    join(
      homedir(),
      ".overseer",
      port === DEFAULT_CONTROL_PORT ? "phone-mcp.json" : `phone-mcp-${port}.json`,
    ),
) {
  let key: string;
  try {
    const config = JSON.parse(await readFile(path, "utf8"));
    if (typeof config.key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(config.key))
      throw new Error("Invalid Overseer phone MCP key file");
    key = config.key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      // oxlint-disable-next-line preserve-caught-error -- Parser errors may quote key file contents.
      throw new Error(
        `Cannot start overseerd with the phone MCP key file at ${path}. Restore a readable, valid file or move it aside to generate a new key on restart.`,
      );
    key = randomBytes(32).toString("base64url");
  }
  return {
    key,
    async publish() {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const stage = `${path}.${crypto.randomUUID()}.tmp`;
      await writeFile(
        stage,
        JSON.stringify({ url: `http://127.0.0.1:${port}/v1/phone/mcp`, key }),
        { mode: 0o600, flag: "wx" },
      );
      await rename(stage, path);
    },
  };
}

export function phoneOperatorThread(request: Request, key: string): string | undefined {
  const threadId = request.headers.get("x-overseer-thread-id");
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
  if (!threadId || threadId.length > 256 || !match) return;
  const expected = createHmac("sha256", key).update(threadId).digest();
  if (timingSafeEqual(expected, Buffer.from(match[1]!, "hex"))) return threadId;
}
