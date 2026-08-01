import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { AttachmentStore } from "./attachments.ts";
import { Ledger, type EventDraft } from "./ledger.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "overseer-attachments-test-"));
  roots.push(root);
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const epoch = ledger.startSessionConnection(
    "session-1",
    "openai",
    "desktop",
    {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-1",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    },
    DEFAULT_VOICE_SETTINGS,
  );
  return { ledger, epoch, store: new AttachmentStore(join(root, "spool"), ledger) };
}

function body(value: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
}

function task(epoch: number, attachmentIds: string[], commandId = "command-1") {
  return {
    protocolVersion: 1,
    sessionId: "session-1",
    provider: "openai",
    connectionEpoch: epoch,
    eventId: `${commandId}-event`,
    commandId,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-08-01T12:00:00.000Z",
    type: "TaskSteer",
    taskId: `${commandId}-task`,
    payload: { instruction: "Read these", attachmentIds },
  };
}

function accepted(commandId: string): EventDraft {
  return {
    eventId: `${commandId}-accepted`,
    source: "operator",
    ingestionPolicy: "eligible",
    taskId: `${commandId}-task`,
    type: "TaskAccepted",
    payload: { title: "Read" },
  };
}

describe("daemon attachment spool", () => {
  test("normalizes Windows path separators before durable admission", async () => {
    const { ledger, epoch, store } = setup();
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "folder\\notes.txt",
      body: body(new TextEncoder().encode("hello")),
    });
    expect(uploaded.filename).toBe("notes.txt");
    await store.close();
    ledger.close();
  });

  test("removes promoted bytes when the live connection fence expires during upload", async () => {
    const { ledger, epoch, store } = setup();
    await expect(
      store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "notes.txt",
        body: body(new TextEncoder().encode("hello")),
        assertLive: () => {
          throw new Error("Attachment fence is no longer active");
        },
      }),
    ).rejects.toThrow("Attachment fence is no longer active");
    expect(ledger.attachmentIds()).toHaveLength(0);
    await store.close();
    ledger.close();
  });

  test("streams, sniffs, atomically binds in order, and resolves verified bytes", async () => {
    const { ledger, epoch, store } = setup();
    const first = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.ts",
      body: body(new TextEncoder().encode("export const answer = 42;")),
    });
    const second = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "pixel.png",
      body: body(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])),
    });
    const command = task(epoch, [second.id, first.id]);
    const committed = ledger.commitCommand(
      command,
      () => [accepted(command.commandId)],
      undefined,
      undefined,
      "desktop-client",
    );
    expect(committed.events[0]?.payload).toEqual({
      title: "Read",
      submission: { text: "Read these", attachments: [second, first] },
    });
    expect((await store.resolve(command.commandId)).map(({ id }) => id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(
      ledger.commitCommand(command, () => [], undefined, undefined, "desktop-client").duplicate,
    ).toBe(true);
    await store.close();
    ledger.close();
  });

  test("rejects cross-owner admission and keeps the ready upload removable", async () => {
    const { ledger, epoch, store } = setup();
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.txt",
      body: body(new TextEncoder().encode("hello")),
    });
    expect(() =>
      ledger.commitCommand(
        task(epoch, [uploaded.id]),
        () => [accepted("command-1")],
        undefined,
        undefined,
        "other-client",
      ),
    ).toThrow("unauthorized");
    await store.remove(uploaded.id, "session-1", "desktop-client", epoch);
    expect(ledger.attachmentRecord(uploaded.id)).toBeUndefined();
    await store.close();
    ledger.close();
  });

  test("rejects unknown binary content and expires only terminal blobs after grace", async () => {
    const { ledger, epoch, store } = setup();
    await expect(
      store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "binary.bin",
        body: body(new Uint8Array([0, 255, 0, 254])),
      }),
    ).rejects.toThrow("Unsupported attachment type");
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.txt",
      body: body(new TextEncoder().encode("hello")),
    });
    const command = task(epoch, [uploaded.id]);
    ledger.commitCommand(
      command,
      () => [accepted(command.commandId)],
      undefined,
      undefined,
      "desktop-client",
    );
    ledger.appendTaskEvent(command.commandId, {
      eventId: "completed",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Done" },
    });
    const terminalAt = ledger.attachmentRecord(uploaded.id)?.terminalAt;
    expect(terminalAt).toBeNumber();
    await store.sweep(terminalAt! + 24 * 60 * 60 * 1_000 + 1);
    expect(ledger.attachmentRecord(uploaded.id)).toBeUndefined();
    await store.close();
    ledger.close();
  });
});
