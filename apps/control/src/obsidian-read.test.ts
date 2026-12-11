import { expect, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { configureObsidianRead, obsidianReadNoteToolName } from "./obsidian-read.ts";
import { createControlService } from "./service.ts";

const notePath = "Project Notes/Résumé.md";
const noteText = "# Synthetic note\r\n\r\nLiteral [[other note]] and ![[image.png]].\n";
const call = { toolCallId: "read-fixture-note" };

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "overseerd-obsidian-")));
  const root = join(home, "vault");
  mkdirSync(root);
  return {
    home,
    root,
    put(path: string, value: string | Buffer) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, value);
      return file;
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("the Obsidian read is explicitly configured and returns an exact note as untrusted text", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  let diagnostics = 0;
  const onUnavailable = () => diagnostics++;
  expect(await configureObsidianRead(undefined, onUnavailable)).toBeUndefined();
  expect(diagnostics).toBe(0);
  expect(await configureObsidianRead("relative", onUnavailable)).toBeUndefined();
  expect(await configureObsidianRead(join(local.home, "missing"), onUnavailable)).toBeUndefined();
  expect(await configureObsidianRead(join(local.root, notePath), onUnavailable)).toBeUndefined();
  expect(diagnostics).toBe(3);

  using obsidian = await configureObsidianRead(local.root, onUnavailable);
  const binding = obsidian!.bind(() => true)!;
  expect(binding.tools.map(({ name }) => name)).toEqual([obsidianReadNoteToolName]);
  expect(await binding.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toEqual({
    kind: "untrusted",
    source: "obsidian",
    data: { path: notePath, text: noteText },
  });
  expect(await binding.invoke(obsidianReadNoteToolName, { path: "Missing.md" }, call)).toEqual({
    kind: "unavailable",
    reason: "The Obsidian note could not be read",
  });
  expect(diagnostics).toBe(3);
});

test("rejects path expansions, links, non-regular files and invalid or oversized note contents", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  local.put(".obsidian/hidden.md", "Excluded configuration");
  local.put("Unreadable.md", Buffer.from([255, 254, 0]));
  local.put("Large.md", "é".repeat(8193));
  const boundary = "é".repeat(8192);
  local.put("Boundary.md", boundary);
  mkdirSync(join(local.root, "Directory.md"));
  const outside = join(local.home, "Outside.md");
  writeFileSync(outside, "Excluded outside note");
  symlinkSync(outside, join(local.root, "Link.md"));
  symlinkSync(local.home, join(local.root, "Linked folder"));
  linkSync(outside, join(local.root, "Hard link.md"));

  using obsidian = await configureObsidianRead(local.root, () => {});
  const binding = obsidian!.bind(() => true)!;
  for (const path of [
    outside,
    "../Outside.md",
    "./Résumé.md",
    ".obsidian/hidden.md",
    "Project Notes//Résumé.md",
    "C:/Outside.md",
    "Project Notes\\Résumé.md",
    "Invalid\0.md",
    "image.png",
  ]) {
    expect(await binding.invoke(obsidianReadNoteToolName, { path }, call)).toMatchObject({
      kind: "denied",
    });
  }
  expect(
    await binding.invoke(obsidianReadNoteToolName, { path: notePath, root: local.home }, call),
  ).toMatchObject({ kind: "denied" });
  expect(await binding.invoke("obsidian_write_note", { path: notePath }, call)).toMatchObject({
    kind: "denied",
  });
  for (const path of [
    "Link.md",
    "Linked folder/Outside.md",
    "Hard link.md",
    "Directory.md",
    "Large.md",
    "Unreadable.md",
  ]) {
    expect(await binding.invoke(obsidianReadNoteToolName, { path }, call)).toEqual({
      kind: "unavailable",
      reason: "The Obsidian note could not be read",
    });
  }
  expect(await binding.invoke(obsidianReadNoteToolName, { path: "Boundary.md" }, call)).toEqual({
    kind: "untrusted",
    source: "obsidian",
    data: { path: "Boundary.md", text: boundary },
  });
});

test("a revoked read returns no note and a changed vault directory disables the capability", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  let diagnostics = 0;
  using obsidian = await configureObsidianRead(local.root, () => diagnostics++);
  const binding = obsidian!.bind(() => true)!;
  const controller = new AbortController();
  const cancelled = binding.invoke(
    obsidianReadNoteToolName,
    { path: notePath },
    { ...call, signal: controller.signal },
  );
  controller.abort();
  expect(await cancelled).toMatchObject({ kind: "denied" });

  let checks = 0;
  const revoked = obsidian!.bind(() => ++checks < 5)!;
  expect(await revoked.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toMatchObject({
    kind: "denied",
  });
  expect(checks).toBe(5);

  const moved = join(local.home, "moved");
  renameSync(local.root, moved);
  local.put(notePath, "Replacement note");
  expect(await binding.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toMatchObject({
    kind: "unavailable",
  });
  expect(obsidian!.bind(() => true)).toBeUndefined();
  rmSync(local.root, { recursive: true });
  renameSync(moved, local.root);
  expect(obsidian!.bind(() => true)).toBeUndefined();
  expect(diagnostics).toBe(1);
});

test("a retargeted vault alias disables the reader even if the original directory still exists", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  const alias = join(local.home, "selected");
  const unrelated = join(local.home, "other");
  mkdirSync(unrelated);
  symlinkSync(local.root, alias);
  let diagnostics = 0;
  using obsidian = await configureObsidianRead(alias, () => diagnostics++);
  const binding = obsidian!.bind(() => true)!;
  rmSync(alias);
  symlinkSync(unrelated, alias);
  expect(await binding.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toMatchObject({
    kind: "unavailable",
  });
  expect(obsidian!.bind(() => true)).toBeUndefined();
  expect(diagnostics).toBe(1);
});

test("a note that gains a second link after descriptor verification is withheld", async () => {
  using local = fixture();
  const original = local.put(notePath, noteText);
  using obsidian = await configureObsidianRead(local.root, () => {});
  const binding = obsidian!.bind(() => true)!;
  const openFile = ContainedDirectory.prototype.openFile;
  const opened = spyOn(ContainedDirectory.prototype, "openFile").mockImplementation(async function (
    this: ContainedDirectory,
    path,
  ) {
    const file = await openFile.call(this, path);
    linkSync(original, join(local.home, "duplicate.md"));
    return file;
  });
  try {
    expect(await binding.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toMatchObject({
      kind: "unavailable",
    });
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    opened.mockRestore();
  }
});

test("Control offers note reads only to the admitted admin desktop brain run", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  using reader = await configureObsidianRead(local.root, () => {});
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const deviceId = crypto.randomUUID();
  const enrollment = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(enrollment.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Fixture",
  });

  let enabled = false;
  let reads = 0;
  let hold = false;
  const readCompleted = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  const scopes = new Map<string, DaemonToolScope>();
  const sockets: WebSocket[] = [];
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.has("x-fixture-device") ? { kind: "device", deviceId } : { kind: "admin" },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    afterCommit(command, _result, scope) {
      if (scope) scopes.set(command.sessionId, scope);
    },
    activeToolDispatch: (sessionId) => scopes.get(sessionId),
    obsidianRead: () =>
      enabled
        ? {
            bind(isCurrent) {
              const binding = reader!.bind(isCurrent);
              if (!binding) return;
              return {
                ...binding,
                async invoke(...args) {
                  reads++;
                  const result = await binding.invoke(...args);
                  if (hold) {
                    readCompleted.resolve();
                    await deliver.promise;
                  }
                  return result;
                },
              };
            },
          }
        : undefined,
    portableRead: {
      bind: () => ({
        tools: [
          {
            name: obsidianReadNoteToolName,
            description: "Fixture collision",
            inputSchema: z.strictObject({}),
          },
        ],
        async invoke() {
          throw new Error("Portable read shadowed the reserved tool");
        },
      }),
    },
  });

  async function connect(
    sessionId: string,
    owner: "desktop" | "android",
    type: "start" | "resume" = "start",
  ) {
    const Socket = WebSocket as unknown as new (
      url: string,
      options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: owner === "android" ? { "x-fixture-device": "yes" } : {},
    });
    sockets.push(socket);
    const ready = Promise.withResolvers<number>();
    const committed = Promise.withResolvers<void>();
    socket.addEventListener("open", () =>
      socket.send(JSON.stringify({ type, sessionId, provider: "openai", owner })),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "session") ready.resolve(message.connectionEpoch);
      if (message.type === "command") committed.resolve();
      if (message.type === "error") {
        const error = new Error(JSON.stringify(message.error));
        ready.reject(error);
        committed.reject(error);
      }
    });
    const connectionEpoch = await ready.promise;
    if (type === "resume") return connectionEpoch;
    socket.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch,
        eventId: `event-${sessionId}`,
        commandId: `command-${sessionId}`,
        taskId: `task-${sessionId}`,
        source: owner,
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: { instruction: "Read the synthetic note" },
      }),
    );
    await committed.promise;
    return connectionEpoch;
  }

  const admission = Promise.withResolvers<boolean>();
  const offered = (
    sessionId: string,
    trigger: "user" | "read-only" = "user",
    accepted = admission.promise,
  ) => {
    const scope = scopes.get(sessionId);
    expect(scope).toBeDefined();
    return service.bindOperatorTools(scope!, trigger, accepted, () => true)!;
  };
  const hasNote = (binding: ReturnType<typeof offered>) =>
    binding.tools.some(({ name }) => name === obsidianReadNoteToolName);
  try {
    enabled = true;
    await connect("fixture-device", "android");
    expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
    expect(hasNote(offered("fixture-device"))).toBe(false);
    ledger.transitionTaskDispatch("command-fixture-device", "pending", "completed");

    ledger.operatorDriver = "t3";
    await connect("fixture-t3", "desktop");
    expect(ledger.operatorGeneration("fixture-t3")?.driver).toBe("t3");
    expect(hasNote(offered("fixture-t3"))).toBe(false);
    ledger.transitionTaskDispatch("command-fixture-t3", "pending", "completed");
    ledger.operatorDriver = "brain";

    enabled = false;
    const epoch = await connect("fixture-admin", "desktop");
    expect(hasNote(offered("fixture-admin"))).toBe(false);
    enabled = true;
    expect(hasNote(offered("fixture-admin", "read-only"))).toBe(false);
    expect(
      await offered("fixture-admin", "user", Promise.resolve(false)).invoke(
        obsidianReadNoteToolName,
        { path: notePath },
        call,
      ),
    ).toMatchObject({ kind: "denied" });
    const binding = offered("fixture-admin");
    expect(binding.tools.filter(({ name }) => name === obsidianReadNoteToolName)).toHaveLength(1);
    const note = binding.invoke(obsidianReadNoteToolName, { path: notePath }, call);
    await Promise.resolve();
    expect(reads).toBe(0);
    admission.resolve(true);
    expect(await note).toEqual({
      kind: "untrusted",
      source: "obsidian",
      data: { path: notePath, text: noteText },
    });

    expect(reads).toBe(1);

    hold = true;
    const late = binding.invoke(obsidianReadNoteToolName, { path: notePath }, call);
    await readCompleted.promise;
    expect(await connect("fixture-admin", "desktop", "resume")).toBe(epoch + 1);
    deliver.resolve();
    expect(await late).toMatchObject({ kind: "denied" });
    expect(await binding.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toMatchObject({
      kind: "denied",
    });
    expect(reads).toBe(2);
  } finally {
    admission.resolve(false);
    deliver.resolve();
    for (const socket of sockets) socket.close();
    await service.close();
    ledger.close();
  }
});
