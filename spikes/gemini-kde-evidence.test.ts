import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseGeminiEvidence,
  patchDesktopForGeminiEvidence,
  waitForGeminiEvidenceCompletion,
} from "./gemini-kde-evidence";

const temporaryPaths: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true })));
});

describe("Gemini KDE evidence supervision", () => {
  test("patches durable lifecycle and provider markers outside console transport", () => {
    const source = `var __create = Object.create;\nclass Host {\n  #acceptProviderEvent(event) {\n  }\n}\nfunction createWindow() {\n  window.webContents.once("did-finish-load", () => {\n  });\n}\n`;
    const patched = patchDesktopForGeminiEvidence(source);
    expect(patched).toContain('kind: "main-start"');
    expect(patched).toContain('kind: "create-window"');
    expect(patched).toContain('"did-fail-load"');
    expect(patched).toContain('"render-process-gone"');
    expect(patched).toContain('kind: "watchdog"');
    expect(patched).toContain('kind: "operation-complete"');
    expect(patched).toContain("appendFileSync");
  });

  test("completes from the durable marker while a descendant retains process pipes", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-evidence-supervisor-"));
    temporaryPaths.push(root);
    const evidencePath = join(root, "evidence.jsonl");
    const row = JSON.stringify({
      sequence: 1,
      recordedAtMs: Date.now(),
      elapsedMs: 4,
      kind: "operation-complete",
      kindCount: 1,
    });
    const child = spawn(
      "bash",
      ["-c", `sleep 2 & printf '%s\\n' '${row}' > '${evidencePath}'; sleep 0.2`],
      {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(child);
    const startedAt = Date.now();
    const records = await waitForGeminiEvidenceCompletion({
      child,
      evidencePath,
      timeoutMs: 1_000,
    });
    expect(records).toEqual([JSON.parse(row)]);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test("fails closed on malformed, failed-load, and exit-before-completion evidence", async () => {
    expect(() => parseGeminiEvidence('{"kind":"operation-complete","content":"no"}\n')).toThrow(
      "malformed",
    );
    const root = await mkdtemp(join(tmpdir(), "gemini-evidence-failure-"));
    temporaryPaths.push(root);
    const failedPath = join(root, "failed.jsonl");
    await writeFile(
      failedPath,
      `${JSON.stringify({ sequence: 1, recordedAtMs: Date.now(), elapsedMs: 1, kind: "did-fail-load", kindCount: 1 })}\n`,
    );
    const waiting = spawn("sleep", ["5"]);
    children.push(waiting);
    await expect(
      waitForGeminiEvidenceCompletion({ child: waiting, evidencePath: failedPath, timeoutMs: 500 }),
    ).rejects.toThrow("did-fail-load");

    const absentPath = join(root, "absent.jsonl");
    const exited = spawn("true");
    children.push(exited);
    await expect(
      waitForGeminiEvidenceCompletion({ child: exited, evidencePath: absentPath, timeoutMs: 500 }),
    ).rejects.toThrow("exited before");

    const latePath = join(root, "late.jsonl");
    const alreadyExited = spawn("true");
    children.push(alreadyExited);
    await new Promise<void>((resolvePromise) => alreadyExited.once("exit", () => resolvePromise()));
    await writeFile(
      latePath,
      `${JSON.stringify({ sequence: 1, recordedAtMs: Date.now(), elapsedMs: 1, kind: "operation-complete", kindCount: 1 })}\n`,
    );
    await expect(
      waitForGeminiEvidenceCompletion({
        child: alreadyExited,
        evidencePath: latePath,
        timeoutMs: 500,
      }),
    ).rejects.toThrow("supervision started");
  });
});
