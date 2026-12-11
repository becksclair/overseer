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
import {
  configureObsidianRead,
  obsidianFindNotesToolName,
  obsidianReadNoteToolName,
} from "./obsidian-read.ts";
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

test("invalid discovery opt-in leaves the exact reader available", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  for (const pathsJson of [
    "[",
    "[]",
    JSON.stringify([".hidden/Note.md"]),
    JSON.stringify(["../Outside.md"]),
    JSON.stringify(["\ud800.md"]),
    JSON.stringify([notePath, notePath]),
    JSON.stringify(Array.from({ length: 33 }, (_, index) => `${index}.md`)),
    " ".repeat(64 * 1024) + JSON.stringify([notePath]),
  ]) {
    let diagnostics = 0;
    using reader = await configureObsidianRead(local.root, () => {}, {
      pathsJson,
      onInvalid: () => diagnostics++,
    });
    const binding = reader!.bind(() => true)!;
    expect(diagnostics).toBe(1);
    expect(binding.tools.map(({ name }) => name)).toEqual([obsidianReadNoteToolName]);
    expect(
      await binding.invoke(obsidianFindNotesToolName, { query: "Synthetic" }, call),
    ).toMatchObject({ kind: "denied" });
    expect(await binding.invoke(obsidianReadNoteToolName, { path: notePath }, call)).toMatchObject({
      data: { path: notePath, text: noteText },
    });
  }
});

test("discovery matches literal text in selected contained notes and reports omitted candidates", async () => {
  using local = fixture();
  const query = "é".repeat(64);
  local.put(notePath, `A qualifying note with ${query} and private fixture text`);
  local.put("Unlisted.md", query);
  local.put(".hidden.md", query);
  local.put("DifferentCase.md", query.toUpperCase());
  local.put("InvalidUtf8.md", Buffer.concat([Buffer.from(query), Buffer.from([255])]));
  local.put("TooBig.md", query + "a".repeat(16 * 1024));
  const outside = join(local.home, "Outside.md");
  writeFileSync(outside, query);
  symlinkSync(outside, join(local.root, "Link.md"));
  symlinkSync(local.home, join(local.root, "Linked folder"));
  linkSync(outside, join(local.root, "Hard link.md"));
  mkdirSync(join(local.root, "Directory.md"));
  using reader = await configureObsidianRead(local.root, () => {}, {
    pathsJson: JSON.stringify([
      "Link.md",
      "Linked folder/Outside.md",
      "Hard link.md",
      "Directory.md",
      "InvalidUtf8.md",
      "TooBig.md",
      "Missing.md",
      "DifferentCase.md",
      notePath,
    ]),
    onInvalid: () => {
      throw new Error("Invalid fixture discovery config");
    },
  });
  const binding = reader!.bind(() => true)!;
  expect(binding.tools.map(({ name }) => name)).toEqual([
    obsidianReadNoteToolName,
    obsidianFindNotesToolName,
  ]);
  for (const args of [
    { query: `${query}é` },
    { query: "\ud83c" },
    { query: "   " },
    { query, paths: ["Unlisted.md"] },
    { query, root: local.home },
  ]) {
    expect(await binding.invoke(obsidianFindNotesToolName, args, call)).toMatchObject({
      kind: "denied",
    });
  }
  expect(await binding.invoke(obsidianFindNotesToolName, { query }, call)).toEqual({
    kind: "untrusted",
    source: "obsidian",
    data: { coverage: "configured-paths", paths: [notePath], incomplete: true },
  });
  expect(
    await binding.invoke(obsidianReadNoteToolName, { path: "Unlisted.md" }, call),
  ).toMatchObject({ data: { path: "Unlisted.md", text: query } });
});

test.each([5, 6])("discovery reports coverage when %i listed notes match", async (count) => {
  using local = fixture();
  const paths = Array.from({ length: count }, (_, index) => `Entry ${index}.md`);
  for (const path of paths) local.put(path, "literal [topic]");
  using reader = await configureObsidianRead(local.root, () => {}, {
    pathsJson: JSON.stringify(paths),
    onInvalid: () => {},
  });
  expect(
    await reader!.bind(() => true)!.invoke(obsidianFindNotesToolName, { query: "[topic]" }, call),
  ).toMatchObject({
    data: { coverage: "configured-paths", paths: paths.slice(0, 5), incomplete: count > 5 },
  });
  expect(
    await reader!.bind(() => true)!.invoke(obsidianFindNotesToolName, { query: ".*" }, call),
  ).toMatchObject({ data: { coverage: "configured-paths", paths: [], incomplete: false } });
});

test("discovery caps the serialized paths before escaping can enlarge the output", async () => {
  using local = fixture();
  const segment = "<".repeat(220);
  const paths = [1, 2, 3].map((index) => `${segment}/${segment}/${segment}${index}.md`);
  for (const path of paths) local.put(path, "topic");
  using reader = await configureObsidianRead(local.root, () => {}, {
    pathsJson: JSON.stringify(paths),
    onInvalid: () => {},
  });
  expect(
    await reader!.bind(() => true)!.invoke(obsidianFindNotesToolName, { query: "topic" }, call),
  ).toMatchObject({
    data: { coverage: "configured-paths", paths: paths.slice(0, 2), incomplete: true },
  });
});

test("one discovery attempt can start per binding, and revocation suppresses the scan", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  local.put("Second.md", noteText);
  using reader = await configureObsidianRead(local.root, () => {}, {
    pathsJson: JSON.stringify([notePath, "Second.md"]),
    onInvalid: () => {},
  });
  let allowed = true;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const openFile = ContainedDirectory.prototype.openFile;
  const opened = spyOn(ContainedDirectory.prototype, "openFile").mockImplementation(async function (
    this: ContainedDirectory,
    path,
  ) {
    const file = await openFile.call(this, path);
    entered.resolve();
    await release.promise;
    return file;
  });
  try {
    const binding = reader!.bind(() => allowed)!;
    for (const query of [123, true]) {
      expect(await binding.invoke(obsidianFindNotesToolName, { query }, call)).toEqual({
        kind: "denied",
        reason: "Invalid Obsidian read request",
      });
    }
    expect(opened).not.toHaveBeenCalled();
    const invoke = () => binding.invoke(obsidianFindNotesToolName, { query: "Synthetic" }, call);
    const pending = invoke();
    await entered.promise;
    expect(await invoke()).toEqual({
      kind: "denied",
      reason: "Obsidian discovery already attempted",
    });
    allowed = false;
    release.resolve();
    expect(await pending).toEqual({ kind: "denied", reason: "Tool binding is no longer active" });
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    opened.mockRestore();
  }
});

test("Control offers note reads only to the admitted admin desktop brain run", async () => {
  using local = fixture();
  local.put(notePath, noteText);
  using reader = await configureObsidianRead(local.root, () => {}, {
    pathsJson: JSON.stringify([notePath]),
    onInvalid: () => {},
  });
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
  let collision = obsidianFindNotesToolName;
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
            name: collision,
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
  const noteTools = (binding: ReturnType<typeof offered>) =>
    binding.tools.map(({ name }) => name).filter((name) => name.startsWith("obsidian_"));
  try {
    enabled = true;
    await connect("fixture-device", "android");
    expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
    expect(noteTools(offered("fixture-device"))).toEqual([]);
    ledger.transitionTaskDispatch("command-fixture-device", "pending", "completed");

    ledger.operatorDriver = "t3";
    await connect("fixture-t3", "desktop");
    expect(ledger.operatorGeneration("fixture-t3")?.driver).toBe("t3");
    expect(noteTools(offered("fixture-t3"))).toEqual([]);
    ledger.transitionTaskDispatch("command-fixture-t3", "pending", "completed");
    ledger.operatorDriver = "brain";

    enabled = false;
    const epoch = await connect("fixture-admin", "desktop");
    expect(noteTools(offered("fixture-admin"))).toEqual([]);
    collision = obsidianReadNoteToolName;
    expect(noteTools(offered("fixture-admin"))).toEqual([]);
    enabled = true;
    expect(noteTools(offered("fixture-admin", "read-only"))).toEqual([]);
    expect(
      await offered("fixture-admin", "user", Promise.resolve(false)).invoke(
        obsidianFindNotesToolName,
        { query: "Synthetic" },
        call,
      ),
    ).toMatchObject({ kind: "denied" });
    const binding = offered("fixture-admin");
    expect(noteTools(binding)).toEqual([obsidianReadNoteToolName, obsidianFindNotesToolName]);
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
    const late = binding.invoke(obsidianFindNotesToolName, { query: "Synthetic" }, call);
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
