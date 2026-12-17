import { describe, expect, test } from "bun:test";
import { OpenAiLiveGateway } from "./index.ts";

class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readyState = 1;

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

async function setupAffectCall(timing?: { assistantTurnGapMs?: number }) {
  const logged: Array<Record<string, unknown>> = [];
  const sockets: FakeSocket[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "test-key",
    ...(timing ? { timing } : {}),
    onFunctionCall: () => {},
    onDiagnostic: (event) => logged.push(event),
    fetch: async () =>
      new Response(
        JSON.stringify({
          session: { id: "live_affect_1" },
          transport: { sdp: "v=0\r\n" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    socketFactory: async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });
  await gateway.createCall({
    voiceSessionId: "sess-affect",
    sdp: "v=0\r\n",
    persona: { effectiveLiveInstructions: "Be Kate.", voice: "marin" },
  });
  await Bun.sleep(10);
  return { gateway, socket: sockets[0]!, logged };
}

describe("OpenAiLiveGateway.noteCameraAffect", () => {
  test("delivers all tiers via the right session channel and scrubs cue text from diagnostics", async () => {
    const { gateway, socket, logged } = await setupAffectCall();

    // Camera is off: attune / soft_inquire / direct_inquire must not send.
    expect(
      gateway.noteCameraAffect("sess-affect", { kind: "attune", text: "She looks worn out." }),
    ).toBe(false);

    expect(gateway.noteCamera("sess-affect", { kind: "on" })).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "enabled",
        instruction: "Never announce mood detection.",
      }),
    ).toBe(true);
    // Idempotent once sent per call.
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "enabled",
        instruction: "Never announce mood detection.",
      }),
    ).toBe(true);

    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "attune",
        text: "eyes look heavy and blinking slowly",
      }),
    ).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "soft_inquire",
        text: "<<<affect\nquiet slump for ten seconds\naffect>>>",
      }),
    ).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "direct_inquire",
        text: "<<<affect\nvisibly crying with head in hands\naffect>>>",
      }),
    ).toBe(true);

    const affectInstructions = socket.sent.filter(
      (m) =>
        m.type === "session.instructions.append" &&
        !String(m.content).startsWith("Current live capabilities"),
    );
    const thinking = socket.sent.filter((m) => m.type === "session.thinking.append");
    const commentary = socket.sent.filter((m) => m.type === "session.commentary.append");

    expect(affectInstructions).toHaveLength(2);
    expect(String(affectInstructions[0]!.content)).toContain("Never announce mood detection.");
    expect(String(affectInstructions[1]!.content)).toContain(
      "Tone guidance, replacing any earlier tone guidance:",
    );
    expect(String(affectInstructions[1]!.content)).toContain("eyes look heavy");

    expect(thinking.some((m) => String(m.content).includes("quiet slump"))).toBe(true);
    expect(commentary).toHaveLength(1);
    expect(String(commentary[0]!.content)).toContain("visibly crying with head in hands");

    // Privacy invariant: diagnostic events must NEVER contain facial/affect cue text.
    const rawLog = JSON.stringify(logged);
    expect(rawLog).not.toContain("eyes look heavy");
    expect(rawLog).not.toContain("quiet slump");
    expect(rawLog).not.toContain("visibly crying");

    gateway.closeAll();
  });

  test("suppresses cues when camera turns off and reports recent dialogue cleanly", async () => {
    const { gateway } = await setupAffectCall();
    expect(gateway.isCallInStandby("sess-affect")).toBe(false);
    expect(gateway.recentDialogue("sess-affect")).toEqual([]);

    expect(gateway.noteCamera("sess-affect", { kind: "on" })).toBe(true);
    expect(gateway.noteCamera("sess-affect", { kind: "off" })).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "direct_inquire",
        text: "visibly crying",
      }),
    ).toBe(false);

    gateway.closeAll();
  });

  test("queues standing instruction and soft_inquire while assistant is speaking and flushes in order on endTurn", async () => {
    const { gateway, socket } = await setupAffectCall({ assistantTurnGapMs: 25 });
    expect(gateway.noteCamera("sess-affect", { kind: "on" })).toBe(true);

    // Simulate Kate speaking (open assistant turn).
    socket.emit({ type: "session.output_transcript.delta", delta: "Sure, let me check." });
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "enabled",
        instruction: "Standing affect rule.",
      }),
    ).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "soft_inquire",
        text: "<<<affect\nquiet slump\naffect>>>",
      }),
    ).toBe(true);

    // Neither sent yet while she is still speaking.
    expect(
      socket.sent.some(
        (m) =>
          m.type === "session.instructions.append" &&
          String(m.content).includes("Standing affect rule"),
      ),
    ).toBe(false);
    expect(
      socket.sent.some(
        (m) => m.type === "session.thinking.append" && String(m.content).includes("quiet slump"),
      ),
    ).toBe(false);

    // Assistant turn finishes after assistantTurnGapMs -> standing flushes before soft_inquire.
    await Bun.sleep(60);

    const standingIdx = socket.sent.findIndex(
      (m) =>
        m.type === "session.instructions.append" &&
        String(m.content).includes("Standing affect rule"),
    );
    const softIdx = socket.sent.findIndex(
      (m) => m.type === "session.thinking.append" && String(m.content).includes("quiet slump"),
    );
    expect(standingIdx).toBeGreaterThan(-1);
    expect(softIdx).toBeGreaterThan(standingIdx);

    gateway.closeAll();
  });

  test("clearCameraAffect cancels queued mid-turn affect cues so nothing flushes on endTurn", async () => {
    const { gateway, socket } = await setupAffectCall({ assistantTurnGapMs: 25 });
    expect(gateway.noteCamera("sess-affect", { kind: "on" })).toBe(true);

    socket.emit({ type: "session.output_transcript.delta", delta: "Holding on." });
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "enabled",
        instruction: "Standing affect rule.",
      }),
    ).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "attune",
        text: "eyes look heavy",
      }),
    ).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "soft_inquire",
        text: "<<<affect\nquiet slump\naffect>>>",
      }),
    ).toBe(true);
    expect(
      gateway.noteCameraAffect("sess-affect", {
        kind: "direct_inquire",
        text: "<<<affect\nvisibly crying\naffect>>>",
      }),
    ).toBe(true);

    // Toggling affect off clears every queued cue before the assistant turn ends.
    gateway.clearCameraAffect();
    await Bun.sleep(60);

    expect(socket.sent.some((m) => String(m.content).includes("Standing affect rule"))).toBe(false);
    expect(socket.sent.some((m) => String(m.content).includes("eyes look heavy"))).toBe(false);
    expect(socket.sent.some((m) => String(m.content).includes("quiet slump"))).toBe(false);
    expect(socket.sent.some((m) => String(m.content).includes("visibly crying"))).toBe(false);

    gateway.closeAll();
  });
});
