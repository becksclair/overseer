import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createT3OperatorManager } from "./t3-operator-manager.ts";

let directory: string;
let workspace: string;
let credentialPath: string;
let server: ReturnType<typeof Bun.serve>;
const calls: string[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "overseer-t3-startup-"));
  workspace = join(directory, "operator workspace");
  credentialPath = join(directory, "credential.json");
  calls.length = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { id, method, params } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });
      let result = {};
      if (method === "tools/call") {
        calls.push(params.name);
        const args = params.arguments;
        if (params.name === "t3_project_read" && args.projectId === "project") {
          result = { structuredContent: { id: "project", workspaceRoot: workspace } };
        } else if (params.name === "t3_project_list") {
          result = { structuredContent: { projects: [], nextCursor: null } };
        } else if (params.name === "t3_project_create") {
          result = { structuredContent: { projectId: "project" } };
        } else return new Response("Unexpected tool call", { status: 400 });
      }
      return Response.json(
        { jsonrpc: "2.0", id, result },
        { headers: { "mcp-session-id": "test" } },
      );
    },
  });
  await writeFile(
    credentialPath,
    JSON.stringify({
      origin: server.url.origin,
      clientId: "fixture",
      accessToken: "fixture",
      expiresAt: Date.now() + 60_000,
    }),
  );
});

afterEach(async () => {
  await server.stop(true);
  await rm(directory, { recursive: true, force: true });
});

test("new project startup installs learning and music skills without obsolete voice instructions", async () => {
  await createT3OperatorManager({ credentialPath, workspaceRoot: workspace });
  expect(calls).toEqual(["t3_project_list", "t3_project_create"]);
  expect(await Bun.file(join(workspace, "AGENTS.md")).exists()).toBeFalse();
  for (const name of ["kate-learn", "music-playback"])
    expect(await Bun.file(join(workspace, ".agents/skills", name, "SKILL.md")).text()).toContain(
      name,
    );
});

test("configured project startup seeds its T3 workspace and preserves operator-owned files", async () => {
  const fallback = join(directory, "unused fallback");
  const options = { credentialPath, projectId: "project", workspaceRoot: fallback };
  const skill = join(workspace, ".agents/skills/kate-learn/SKILL.md");
  const existingSkill = join(workspace, ".agents/skills/custom/SKILL.md");
  const instructions = join(workspace, "AGENTS.md");
  await Bun.write(existingSkill, "Local workflow\n");
  await Bun.write(instructions, "Local instructions\n");

  await createT3OperatorManager(options);
  expect(await Bun.file(skill).text()).toBe(
    await Bun.file(
      new URL("../../../packages/t3-operator/skills/kate-learn/SKILL.md", import.meta.url),
    ).text(),
  );
  await writeFile(skill, "Edited learning skill\n");
  await createT3OperatorManager(options);
  expect(await Bun.file(skill).text()).toBe("Edited learning skill\n");
  expect(await Bun.file(existingSkill).text()).toBe("Local workflow\n");
  expect(await Bun.file(instructions).text()).toBe("Local instructions\n");
  expect(existsSync(fallback)).toBe(false);
  expect(calls).toEqual(["t3_project_read", "t3_project_read"]);
});
