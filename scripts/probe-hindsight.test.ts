import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Both the probe and its two daemon processes run with a loopback-only fake Collective service.
test("one eligible Brain turn reaches private capture and a new process recalls only by marker", async () => {
  const calls: string[] = [];
  let written = "";
  let document = "";
  const operation_id = crypto.randomUUID();
  const bank_id = "synthetic";
  const peer = "kate-dev";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\/prefix\/ext\/overseer\/v1\//, "");
      const role =
        request.headers.get("authorization") === "Bearer synthetic-read" ? "companion" : "capture";
      calls.push(role + " " + path.split("/")[0]);
      if (path === "identity")
        return Response.json({
          peer_id: peer,
          role,
          bank_id,
          scope: "development",
          private_only: true,
        });
      if (path === "retain") {
        const { items } = (await request.json()) as {
          items: { content: string; document_id: string }[];
        };
        written = items[0]!.content;
        document = items[0]!.document_id;
        return Response.json({ operation_id, bank_id, document_ids: [document] }, { status: 202 });
      }
      if (path === "receipts/" + operation_id)
        return Response.json({ operation_id, bank_id, status: "completed", terminal: true });
      if (path === "recall") {
        const { query } = (await request.json()) as { query: string };
        const marker = written.match(/marked ([a-f0-9-]+),/)?.[1];
        const value = written.match(/code is ([a-f0-9]+)\./)?.[1];
        const domain = "private:" + peer;
        const found = marker && value && query.includes(marker) && !query.includes(value);
        return Response.json({
          viewer: peer,
          bank_id,
          domains: [domain],
          items: found ? [{ text: value, domain, owner: peer }] : [],
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const dir = await mkdtemp(join(tmpdir(), "probe-test-"));
  try {
    const preload = join(dir, "loopback.ts");
    await writeFile(
      preload,
      `
      const original = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        if(typeof input === "string" && input.startsWith("https://synthetic.invalid/"))
          return original(input.replace("https://synthetic.invalid", "${server.url.origin}"), init);
        if (!String(input).startsWith("http://127.0.0.1:")) throw new Error("Non-fixture request");
        return original(input,init);
      }
    `,
    );
    const helpers = join(dir, "Overseer.app/Contents/Helpers");
    await mkdir(helpers, { recursive: true });
    const helper = join(helpers, "overseerd");
    const main = resolve(import.meta.dir, "../apps/control/src/main.ts");
    await writeFile(
      helper,
      `#!/bin/sh\nexec "${process.execPath}" --no-env-file --preload "${preload}" "${main}"\n`,
      { mode: 0o700 },
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--preload",
        preload,
        join(import.meta.dir, "probe-hindsight.ts"),
        "--development",
        "--helper",
        helper,
      ],
      {
        env: {
          HOME: dir,
          PATH: "/usr/bin:/bin",
          TMPDIR: dir,
          OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://synthetic.invalid/prefix/",
          OVERSEER_HINDSIGHT_DEV_BANK_ID: bank_id,
          OVERSEER_HINDSIGHT_DEV_PEER_ID: peer,
          OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: "synthetic-read",
          OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "synthetic-write",
          OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
        },
        cwd: dir,
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(output.trim()).toBe(
      "Development memory verified. One completed capture and one fenced recall after restart.",
    );
    const callsOf = (role: string) =>
      calls.flatMap((call) => (call.startsWith(role) ? call.slice(role.length + 1) : []));
    expect(callsOf("capture")).toEqual(["identity", "identity", "retain", "receipts"]);
    // With the words of each request, and then by the tool.
    expect(callsOf("companion")).toEqual(["identity", "recall", "recall", "recall"]);
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
