import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionCodingLeaseStore } from "./production-coding-lease.ts";

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "overseer-production-coding-lease-"));
  roots.push(root);
  const projectDirectory = join(root, "home", "projects", "overseer");
  const statePath = join(root, "state", "leases.json");
  return {
    root,
    projectDirectory,
    statePath,
    store: new ProductionCodingLeaseStore({ projectDirectory, statePath }),
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("production coding acceptance lease", () => {
  test("creates only the fixed contained fixture and never persists its credential", async () => {
    const { store, statePath, projectDirectory } = await fixture();
    const prepared = await store.prepare("run-1");
    expect(prepared.status).toMatchObject({
      runId: "run-1",
      state: "prepared",
      fixtureRelativePath: ".overseer/production-coding-acceptance/run-1",
      fixture: {
        present: true,
        artifactChanged: false,
        files: ["acceptance-target.test.ts", "acceptance-target.ts"],
      },
    });
    expect(
      await readFile(
        join(projectDirectory, prepared.status.fixtureRelativePath, "acceptance-target.ts"),
        "utf8",
      ),
    ).toBe('export const acceptanceValue = "before";\n');
    expect(await readFile(statePath, "utf8")).not.toContain(prepared.credential);
    await expect(store.prepare("../escape")).rejects.toThrow("runId is invalid");
    await expect(store.prepare("run-2")).rejects.toThrow(
      "Another production coding lease is active",
    );
  });

  test("claims once, fences both identities, and returns one immutable instruction", async () => {
    const { store, projectDirectory } = await fixture();
    const { credential } = await store.prepare("run-identity");
    await store.claim(credential, "voice-owned");
    await expect(store.claim(credential, "voice-other")).rejects.toThrow("already claimed");
    await expect(store.bind(credential, "voice-other", "opencode-owned")).rejects.toThrow(
      "voice identity does not match",
    );
    await store.bind(credential, "voice-owned", "opencode-owned");
    const instruction = await store.instructionFor("voice-owned");
    expect(instruction).toContain(
      ".overseer/production-coding-acceptance/run-identity/acceptance-target.ts",
    );
    expect(instruction).toContain("bun test");
    expect(instruction).not.toContain("voice-owned");
    const command = instruction?.match(/BEGIN EXACT BASH COMMAND (.+) END EXACT BASH COMMAND/)?.[1];
    expect(command).toBeString();
    const execution = Bun.spawn(["bash", "-lc", command!], {
      cwd: projectDirectory,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      execution.exited,
      new Response(execution.stdout).text(),
      new Response(execution.stderr).text(),
    ]);
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
    expect(await store.status(credential)).toMatchObject({
      fixture: { artifactChanged: true },
    });
    expect(await store.status(credential)).toMatchObject({
      state: "bound",
      instructionDispatched: false,
    });
    await expect(store.instructionFor("voice-owned")).rejects.toThrow("already dispatched");
    await store.cancelInstructionDispatch("voice-owned");
    expect(await store.instructionFor("voice-owned")).toBe(instruction);
    await store.markInstructionDispatched("voice-owned");
    expect(await store.instructionFor("voice-other")).toBeUndefined();
    expect(await store.status(credential)).toMatchObject({
      state: "dispatched",
      voiceSessionId: "voice-owned",
      opencodeSessionId: "opencode-owned",
      instructionDispatched: true,
    });
  });

  test("recovers an interrupted transient claim as prepared after restart", async () => {
    const { store, statePath, projectDirectory } = await fixture();
    const { credential } = await store.prepare("run-interrupted-claim");
    await store.claim(credential, "voice-interrupted");
    expect(await store.status(credential)).toMatchObject({
      state: "claimed",
      voiceSessionId: "voice-interrupted",
    });

    const restarted = new ProductionCodingLeaseStore({ projectDirectory, statePath });
    expect(await restarted.status(credential)).toMatchObject({
      state: "prepared",
      voiceSessionId: undefined,
    });
    await restarted.claim(credential, "voice-recovered");
    await restarted.bind(credential, "voice-recovered", "opencode-recovered");
    expect(await restarted.status(credential)).toMatchObject({
      state: "bound",
      voiceSessionId: "voice-recovered",
      opencodeSessionId: "opencode-recovered",
    });
  });

  test("does not publish failed prepare or bind persistence transitions", async () => {
    const { store, statePath, projectDirectory } = await fixture();
    await mkdir(statePath, { recursive: true });
    await expect(store.prepare("run-persist-retry")).rejects.toThrow();
    await expect(
      lstat(
        join(projectDirectory, ".overseer", "production-coding-acceptance", "run-persist-retry"),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await rm(statePath, { recursive: true });

    const { credential } = await store.prepare("run-persist-retry");
    await store.claim(credential, "voice-persist-retry");
    await rm(statePath);
    await mkdir(statePath);
    await expect(
      store.bind(credential, "voice-persist-retry", "opencode-persist-retry"),
    ).rejects.toThrow();
    expect(await store.status(credential)).toMatchObject({
      state: "claimed",
      voiceSessionId: "voice-persist-retry",
      opencodeSessionId: undefined,
    });
    await rm(statePath, { recursive: true });
    await store.rollback(credential, "voice-persist-retry");
    await store.claim(credential, "voice-persist-recovered");
    await store.bind(credential, "voice-persist-recovered", "opencode-persist-recovered");
    expect(await store.status(credential)).toMatchObject({ state: "bound" });
  });

  test("keeps a successful delegation fenced when durable dispatch marking must retry", async () => {
    const { store, statePath } = await fixture();
    const { credential } = await store.prepare("run-dispatch-persist-retry");
    await store.claim(credential, "voice-dispatch-persist-retry");
    await store.bind(credential, "voice-dispatch-persist-retry", "opencode-dispatch-persist-retry");
    await store.instructionFor("voice-dispatch-persist-retry");

    await rm(statePath);
    await mkdir(statePath);
    await expect(store.markInstructionDispatched("voice-dispatch-persist-retry")).rejects.toThrow();
    await expect(store.instructionFor("voice-dispatch-persist-retry")).rejects.toThrow(
      "already dispatched",
    );
    expect(await store.status(credential)).toMatchObject({
      state: "bound",
      instructionDispatched: false,
    });

    await rm(statePath, { recursive: true });
    await store.markInstructionDispatched("voice-dispatch-persist-retry");
    expect(await store.status(credential)).toMatchObject({
      state: "dispatched",
      instructionDispatched: true,
    });
  });

  test("rolls an undispatched claim back to a reusable prepared lease", async () => {
    const { store } = await fixture();
    const { credential } = await store.prepare("run-rollback");
    await store.claim(credential, "voice-first");
    await store.bind(credential, "voice-first", "opencode-first");
    await expect(store.rollback(credential, "voice-first", "opencode-wrong")).rejects.toThrow(
      "rollback identity does not match",
    );
    await store.rollback(credential, "voice-first", "opencode-first");
    expect(await store.status(credential)).toMatchObject({ state: "prepared" });
    await store.claim(credential, "voice-second");
    await store.bind(credential, "voice-second", "opencode-second");
    expect(await store.status(credential)).toMatchObject({
      voiceSessionId: "voice-second",
      opencodeSessionId: "opencode-second",
    });
  });

  test("can abandon an unclaimed prepared fixture without inventing a session deletion", async () => {
    const { store } = await fixture();
    const { credential } = await store.prepare("run-abandoned");
    let asserted = false;
    const cleaned = await store.release(credential, () => {
      asserted = true;
    });
    expect(asserted).toBe(false);
    expect(cleaned).toMatchObject({
      state: "cleaned",
      instructionDispatched: false,
      fixture: { present: false },
    });
  });

  test("can abandon a transient claim that never acquired a provider identity", async () => {
    const { store } = await fixture();
    const { credential } = await store.prepare("run-transient-abandoned");
    await store.claim(credential, "voice-transient");
    let asserted = false;
    const cleaned = await store.release(credential, () => {
      asserted = true;
    });
    expect(asserted).toBe(false);
    expect(cleaned).toMatchObject({ state: "cleaned", fixture: { present: false } });
  });

  test("survives restart and releases only after exact session deletion is proven", async () => {
    const { store, statePath, projectDirectory } = await fixture();
    const { credential, status } = await store.prepare("run-restart");
    await store.claim(credential, "voice-restart");
    await store.bind(credential, "voice-restart", "opencode-restart");
    const instruction = await store.instructionFor("voice-restart");
    expect(instruction).toBeString();
    await store.markInstructionDispatched("voice-restart");
    const target = join(projectDirectory, status.fixtureRelativePath, "acceptance-target.ts");
    await writeFile(target, 'export const acceptanceValue = "after";\n');
    const sibling = join(projectDirectory, ".overseer", "sibling-preserved");
    await writeFile(sibling, "owned by another subsystem\n");

    const restarted = new ProductionCodingLeaseStore({ projectDirectory, statePath });
    expect(await restarted.status(credential)).toMatchObject({
      state: "dispatched",
      fixture: { artifactChanged: true },
    });
    await expect(
      restarted.release(credential, () => {
        throw new Error("session still exists");
      }),
    ).rejects.toThrow("session still exists");
    expect((await restarted.status(credential)).fixture.present).toBe(true);

    let assertedIdentity: unknown;
    const cleaned = await restarted.release(credential, (identity) => {
      assertedIdentity = identity;
    });
    expect(assertedIdentity).toEqual({
      voiceSessionId: "voice-restart",
      opencodeSessionId: "opencode-restart",
    });
    expect(cleaned).toMatchObject({ state: "cleaned", fixture: { present: false } });
    expect(await readFile(sibling, "utf8")).toBe("owned by another subsystem\n");

    const afterSecondRestart = new ProductionCodingLeaseStore({ projectDirectory, statePath });
    expect(await afterSecondRestart.status(credential)).toMatchObject({
      state: "cleaned",
      fixture: { present: false },
    });
  });

  test("recovers only the exact dispatched missing fixture with finalized deletion evidence", async () => {
    const { store, statePath, projectDirectory } = await fixture();
    const { credential, status } = await store.prepare("run-finalized-recovery");
    await store.claim(credential, "voice-finalized-recovery");
    await store.bind(credential, "voice-finalized-recovery", "opencode-finalized-recovery");
    await store.instructionFor("voice-finalized-recovery");
    await store.markInstructionDispatched("voice-finalized-recovery");

    let inspectedIdentity: unknown;
    await expect(
      store.recoverFinalizedMissingFixture("run-finalized-recovery", (identity) => {
        inspectedIdentity = identity;
        return true;
      }),
    ).rejects.toThrow("already absent fixture");
    expect(inspectedIdentity).toBeUndefined();

    await rm(join(projectDirectory, status.fixtureRelativePath), { recursive: true });
    await expect(store.recoverFinalizedMissingFixture("run-other", () => true)).rejects.toThrow(
      "Unknown production coding runId",
    );
    await expect(
      store.recoverFinalizedMissingFixture("run-finalized-recovery", () => false),
    ).rejects.toThrow("finalized exact session deletion");
    expect(await store.status(credential)).toMatchObject({ state: "dispatched" });

    const reconciled = await store.recoverFinalizedMissingFixture(
      "run-finalized-recovery",
      (identity) => {
        inspectedIdentity = identity;
        return true;
      },
    );
    expect(inspectedIdentity).toEqual({
      voiceSessionId: "voice-finalized-recovery",
      opencodeSessionId: "opencode-finalized-recovery",
    });
    expect(reconciled).toMatchObject({ state: "cleaned", fixture: { present: false } });

    const restarted = new ProductionCodingLeaseStore({ projectDirectory, statePath });
    expect(await restarted.status(credential)).toMatchObject({
      state: "cleaned",
      fixture: { present: false },
    });
    await expect(
      restarted.recoverFinalizedMissingFixture("run-finalized-recovery", () => true),
    ).rejects.toThrow("not a recoverable dispatched run");
  });
});
