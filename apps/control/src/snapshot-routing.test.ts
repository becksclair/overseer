import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { startBoundSession, VALID_PNG } from "./test-support.ts";
import { createControlService } from "./service.ts";
import { SnapshotStore } from "./snapshot-store.ts";

describe("Snapshot HTTP fence and TaskSteer canary exclusion (Phase 1a)", () => {
  test("POST and DELETE /v1/sessions/:id/snapshots enforce desktop connection fence and purge on disconnect", async () => {
    const snapshots = new SnapshotStore();
    const armed: string[] = [];
    const cleared: string[] = [];
    const service = createControlService({
      port: 0,
      snapshots,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-secret" ? { kind: "admin" } : false,
      onSnapshotArmed: (meta) => armed.push(meta.snapshotId),
      onSnapshotCleared: (sessionId) => cleared.push(sessionId),
    });

    const baseUrl = `http://127.0.0.1:${service.port}`;
    try {
      // Connect desktop WebSocket to establish session + connectionEpoch.
      const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desktop-main",
        },
      } as never);
      const sessionReady = new Promise<{ sessionId: string; connectionEpoch: number }>(
        (resolve) => {
          ws.addEventListener("message", (ev) => {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (msg.type === "session") {
              resolve({
                sessionId: String(msg.sessionId),
                connectionEpoch: Number(msg.connectionEpoch),
              });
            }
          });
        },
      );
      await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
      ws.send(
        JSON.stringify({
          type: "start",
          sessionId: "snap-sess-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const { sessionId, connectionEpoch } = await sessionReady;

      // Wrong epoch is rejected.
      const badEpoch = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desktop-main",
          "x-connection-epoch": String(connectionEpoch + 99),
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 640,
          imageHeight: 400,
          window: { id: 7, title: "Code", ownerName: "Code", pid: 77 },
        }),
      });
      expect(badEpoch.status).toBe(403);

      // Valid desktop fence succeeds and arms Live.
      const ok = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desktop-main",
          "x-connection-epoch": String(connectionEpoch),
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 640,
          imageHeight: 400,
          window: { id: 7, title: "Code", ownerName: "Code", pid: 77 },
          axText: "Visible error text",
        }),
      });
      expect(ok.status).toBe(201);
      expect(armed).toHaveLength(1);
      expect(snapshots.hasActive(sessionId)).toBe(true);

      // DELETE clears immediately.
      const del = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desktop-main",
          "x-connection-epoch": String(connectionEpoch),
        },
      });
      expect(del.status).toBe(200);
      expect(snapshots.hasActive(sessionId)).toBe(false);
      expect(cleared).toContain(sessionId);

      // Upload again, then disconnect WebSocket -> automatic purge!
      const ok2 = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desktop-main",
          "x-connection-epoch": String(connectionEpoch),
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 640,
          imageHeight: 400,
          window: { id: 8, title: "Ghostty", ownerName: "Ghostty", pid: 88 },
        }),
      });
      expect(ok2.status).toBe(201);
      expect(snapshots.hasActive(sessionId)).toBe(true);

      ws.close();
      await until(() => !snapshots.hasActive(sessionId), "the end of the connection");
      expect(snapshots.hasActive(sessionId)).toBe(false);
    } finally {
      await service.close();
    }
  });

  test("visual turns marked ingestionPolicy:'exclude' never leak into subsequent TaskSteer transcript tails", () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    try {
      const epoch = startBoundSession(ledger, "sess-canary", "openai", "desktop", {
        voiceSessionId: "sess-canary",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "t3-thread-1",
        directory: "/tmp",
        providerId: "codex",
        modelId: "gpt-6.1-terra",
        variant: "[]",
        agent: "overseer",
      });

      // Normal eligible conversation turn.
      ledger.appendEvent("sess-canary", epoch, {
        eventId: "u-normal",
        source: "openai",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "u-normal", text: "We are refactoring the navbar." },
      });
      // Visual Q&A turns with distinctive canary phrase marked exclude.
      ledger.appendEvent("sess-canary", epoch, {
        eventId: "u-visual",
        source: "openai",
        ingestionPolicy: "exclude",
        type: "UserTurnFinal",
        payload: { turnId: "u-visual", text: "Look at this secret screen." },
      });
      ledger.appendEvent("sess-canary", epoch, {
        eventId: "a-visual",
        source: "openai",
        ingestionPolicy: "exclude",
        type: "AssistantTurnFinal",
        payload: { turnId: "a-visual", text: "Canary phrase COBALT-7712 is on the left." },
      });

      // Now commit a TaskSteer with includeTranscriptTail: true.
      const cmdId = "cmd-steer-1";
      ledger.commitCommand(
        {
          protocolVersion: 1,
          sessionId: "sess-canary",
          provider: "openai",
          connectionEpoch: epoch,
          eventId: "ev-steer-1",
          commandId: cmdId,
          taskId: "task-1",
          source: "openai",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Update the navbar test", includeTranscriptTail: true },
        },
        () => [
          {
            eventId: "ev-task-start",
            source: "operator",
            ingestionPolicy: "eligible",
            type: "TaskAccepted",
            taskId: "task-1",
            payload: { title: "Update the navbar test" },
          },
        ],
        () => {},
      );
      const dispatch = ledger.taskDispatchForCommand(cmdId);
      const tailText = JSON.stringify(dispatch?.transcriptTail ?? {});
      expect(tailText).toContain("refactoring the navbar");
      expect(tailText).not.toContain("COBALT-7712");
      expect(tailText).not.toContain("secret screen");

      // Startup context snapshot must also exclude ingestionPolicy:'exclude' turns across call reconstruction.
      const captured = ledger.captureContextSnapshot({
        snapshotId: "snap-ctx-1",
        voiceSessionId: "sess-canary",
        connectionEpoch: epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
      });
      const snapshotText = JSON.stringify(captured.snapshot.dialogue);
      expect(snapshotText).toContain("refactoring the navbar");
      expect(snapshotText).not.toContain("COBALT-7712");
      expect(snapshotText).not.toContain("secret screen");
    } finally {
      ledger.close();
    }
  });

  test("superseded desktop socket cannot POST or DELETE snapshots after a newer connection resumes the session", async () => {
    const snapshots = new SnapshotStore();
    const service = createControlService({
      port: 0,
      snapshots,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-secret" ? { kind: "admin" } : false,
    });
    const baseUrl = `http://127.0.0.1:${service.port}`;
    try {
      const openConn = async (clientId: string, mode: "start" | "resume") => {
        const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
          headers: { Authorization: "Bearer admin-secret", "x-client-id": clientId },
        } as never);
        const ready = new Promise<{ connectionEpoch: number }>((resolve) => {
          ws.addEventListener("message", (ev) => {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (msg.type === "session") resolve({ connectionEpoch: Number(msg.connectionEpoch) });
          });
        });
        await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
        ws.send(
          JSON.stringify({
            type: mode,
            sessionId: "snap-sess-epoch",
            provider: "openai",
            owner: "desktop",
          }),
        );
        return { ws, ...(await ready) };
      };

      const oldConn = await openConn("desk-old", "start");
      const newConn = await openConn("desk-new", "resume");
      expect(newConn.connectionEpoch).toBeGreaterThan(oldConn.connectionEpoch);

      // New connection uploads a snapshot.
      const ok = await fetch(`${baseUrl}/v1/sessions/snap-sess-epoch/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desk-new",
          "x-connection-epoch": String(newConn.connectionEpoch),
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 320,
          imageHeight: 200,
          window: { id: 1, title: "Zed", ownerName: "Zed", pid: 10 },
        }),
      });
      expect(ok.status).toBe(201);

      // Old socket is still open, yet its stale epoch must be refused on both POST and DELETE.
      const stalePost = await fetch(`${baseUrl}/v1/sessions/snap-sess-epoch/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desk-old",
          "x-connection-epoch": String(oldConn.connectionEpoch),
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 320,
          imageHeight: 200,
          window: { id: 2, title: "Old", ownerName: "Old", pid: 20 },
        }),
      });
      expect(stalePost.status).toBe(403);

      const staleDel = await fetch(`${baseUrl}/v1/sessions/snap-sess-epoch/snapshots`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desk-old",
          "x-connection-epoch": String(oldConn.connectionEpoch),
        },
      });
      expect(staleDel.status).toBe(403);
      expect(snapshots.hasActive("snap-sess-epoch")).toBe(true);

      oldConn.ws.close();
      newConn.ws.close();
    } finally {
      await service.close();
    }
  });

  test("server-side X-Snapshot-Generation fence rejects delayed pre-Clear uploads and preserves newer captures", async () => {
    const snapshots = new SnapshotStore({ maxPerSession: 3 });
    const armed: string[] = [];
    const cleared: Array<{
      sessionId: string;
      preserveArm?: boolean;
      minClientGeneration?: number;
      isReplaced?: boolean;
    }> = [];
    const bound: string[] = [];
    const service = createControlService({
      port: 0,
      snapshots,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-secret" ? { kind: "admin" } : false,
      onSnapshotArmed: (meta) => armed.push(meta.window.title),
      onSnapshotTurnBound: (_sessionId, turnId) => {
        bound.push(turnId);
        return turnId === "accepted";
      },
      onSnapshotCleared: (sessionId, opts) => cleared.push({ sessionId, ...opts }),
    });
    const baseUrl = `http://127.0.0.1:${service.port}`;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { Authorization: "Bearer admin-secret", "x-client-id": "desk-gen" },
      } as never);
      const ready = new Promise<{ sessionId: string; connectionEpoch: number }>((resolve) => {
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.type === "session") {
            resolve({
              sessionId: String(msg.sessionId),
              connectionEpoch: Number(msg.connectionEpoch),
            });
          }
        });
      });
      await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
      ws.send(
        JSON.stringify({
          type: "start",
          sessionId: "snap-sess-gen",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const { sessionId, connectionEpoch } = await ready;

      // Clear advances generation to 1.
      const clear1 = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "1",
        },
      });
      expect(clear1.status).toBe(200);

      // Fresh capture B at generation 1 succeeds and arms.
      const postB = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "1",
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 320,
          imageHeight: 200,
          window: { id: 2, title: "Capture B", ownerName: "Zed", pid: 20 },
        }),
      });
      expect(postB.status).toBe(201);

      // Delayed pre-Clear upload A at generation 0 is rejected 409 without storing, arming, or wiping B.
      const staleA = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "0",
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 320,
          imageHeight: 200,
          window: { id: 1, title: "Capture A", ownerName: "Old", pid: 10 },
        }),
      });
      expect(staleA.status).toBe(409);
      expect(armed).toEqual(["Capture B"]);
      expect(snapshots.latest(sessionId)?.window.title).toBe("Capture B");

      // Reordered DELETE for generation 1 leaves generation 1 (Capture B) intact.
      const reorderedClear = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "1",
        },
      });
      expect(reorderedClear.status).toBe(200);
      expect(snapshots.latest(sessionId)?.window.title).toBe("Capture B");

      // Next Clear at generation 2 removes Capture B.
      const clear2 = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "2",
        },
      });
      expect(clear2.status).toBe(200);
      expect(snapshots.hasActive(sessionId)).toBe(false);

      // Generation-4 capture arriving BEFORE its DELETE advances the floor immediately so delayed
      // generation-3 uploads are rejected 409 (cannot evict gen-4) and older turns get invalidated.
      const clearedBeforeGen4 = cleared.length;
      const postGen4 = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret",
          "Content-Type": "application/json",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "4",
        },
        body: JSON.stringify({
          pngBase64: VALID_PNG.toString("base64"),
          imageWidth: 320,
          imageHeight: 200,
          window: { id: 4, title: "Capture Gen4", ownerName: "Zed", pid: 40 },
        }),
      });
      expect(postGen4.status).toBe(201);
      expect(cleared.slice(clearedBeforeGen4)).toEqual([
        { sessionId, preserveArm: true, minClientGeneration: 4, isReplaced: true },
      ]);
      for (let i = 0; i < 3; i += 1) {
        const delayedGen3 = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
          method: "POST",
          headers: {
            Authorization: "Bearer admin-secret",
            "Content-Type": "application/json",
            "x-client-id": "desk-gen",
            "x-connection-epoch": String(connectionEpoch),
            "x-snapshot-generation": "3",
          },
          body: JSON.stringify({
            pngBase64: VALID_PNG.toString("base64"),
            imageWidth: 320,
            imageHeight: 200,
            window: { id: 30 + i, title: `Delayed Gen3 ${i}`, ownerName: "Old", pid: 30 },
          }),
        });
        expect(delayedGen3.status).toBe(409);
      }
      expect(snapshots.latest(sessionId)?.window.title).toBe("Capture Gen4");

      // Delayed DELETE@4 still emits onSnapshotCleared with preserveArm:true while keeping Capture Gen4.
      const clearedBeforeDel4 = cleared.length;
      const del4 = await fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desk-gen",
          "x-connection-epoch": String(connectionEpoch),
          "x-snapshot-generation": "4",
        },
      });
      expect(del4.status).toBe(200);
      expect(snapshots.latest(sessionId)?.window.title).toBe("Capture Gen4");
      expect(cleared.slice(clearedBeforeDel4)).toEqual([
        { sessionId, preserveArm: true, minClientGeneration: 4 },
      ]);
      const uploadCapture = (sequence: number) =>
        fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
          method: "POST",
          headers: {
            Authorization: "Bearer admin-secret",
            "Content-Type": "application/json",
            "x-client-id": "desk-gen",
            "x-connection-epoch": String(connectionEpoch),
            "x-snapshot-generation": "4",
            "x-snapshot-capture-sequence": String(sequence),
          },
          body: JSON.stringify({
            pngBase64: VALID_PNG.toString("base64"),
            imageWidth: 320,
            imageHeight: 200,
            window: { id: sequence, title: `Capture ${sequence}`, ownerName: "App", pid: 40 },
          }),
        });
      expect((await uploadCapture(2)).status).toBe(201);
      expect((await uploadCapture(1)).status).toBe(409);
      expect(snapshots.latest(sessionId)?.window.title).toBe("Capture 2");
      const uploadForTurn = (visualTurnId: string, pngBase64: string) =>
        fetch(`${baseUrl}/v1/sessions/${sessionId}/snapshots`, {
          method: "POST",
          headers: {
            Authorization: "Bearer admin-secret",
            "Content-Type": "application/json",
            "x-client-id": "desk-gen",
            "x-connection-epoch": String(connectionEpoch),
            "x-snapshot-generation": "5",
          },
          body: JSON.stringify({
            arm: false,
            visualTurnId,
            pngBase64,
            imageWidth: 320,
            imageHeight: 200,
            window: { id: 5, title: "Voice capture", ownerName: "App", pid: 40 },
          }),
        });
      const clearsBeforeTurnUploads = cleared.length;
      expect((await uploadForTurn("accepted", "not-a-png")).status).toBe(400);
      expect(bound).toEqual([]);
      expect((await uploadForTurn("expired", VALID_PNG.toString("base64"))).status).toBe(409);
      expect(bound).toEqual(["expired"]);
      expect(cleared).toHaveLength(clearsBeforeTurnUploads);
      expect(snapshots.latest(sessionId)?.window.title).toBe("Capture 2");
      expect((await uploadForTurn("accepted", VALID_PNG.toString("base64"))).status).toBe(201);
      expect(bound).toEqual(["expired", "accepted"]);
      expect(cleared).toHaveLength(clearsBeforeTurnUploads + 1);
      expect(snapshots.list(sessionId).map((entry) => entry.window.title)).toEqual([
        "Voice capture",
      ]);
      ws.close();
    } finally {
      await service.close();
    }
  });

  test("session-scoped desktopSnapshotActions dispatches capture_window_snapshot and read_selection without exposing them on phoneMcp (Phase 1b)", async () => {
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-secret" ? { kind: "admin" } : false,
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desktop-snap",
        },
      } as never);
      const receivedActions: Array<Record<string, unknown>> = [];
      const ready = new Promise<{ sessionId: string; connectionEpoch: number }>((resolve) => {
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.type === "session") {
            resolve({
              sessionId: String(msg.sessionId),
              connectionEpoch: Number(msg.connectionEpoch),
            });
          } else if (msg.type === "phone.action") {
            receivedActions.push(msg);
            const action = msg.action as { kind?: string };
            ws.send(
              JSON.stringify({
                type: "phone.result",
                requestId: msg.requestId,
                sessionId: msg.sessionId,
                connectionEpoch: msg.connectionEpoch,
                result:
                  action.kind === "read_selection"
                    ? {
                        status: "selected_text",
                        text: "a".repeat(7_999) + "😀",
                        appName: "Code",
                      }
                    : { status: "captured", snapshotId: "snap-123" },
              }),
            );
          }
        });
      });
      await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
      ws.send(
        JSON.stringify({
          type: "start",
          sessionId: "snap-action-sess",
          provider: "openai",
          owner: "desktop",
          desktopSnapshotActions: 1,
        }),
      );
      const { sessionId } = await ready;

      const cap = await service.dispatchDesktopSnapshotAction(sessionId, {
        kind: "capture_window_snapshot",
        allowMessaging: false,
      });
      expect(cap).toEqual({ status: "captured", snapshotId: "snap-123" });

      const sel = await service.dispatchDesktopSnapshotAction(sessionId, {
        kind: "read_selection",
      });
      expect(sel).toEqual({
        status: "selected_text",
        text: "a".repeat(7_999),
        appName: "Code",
      });
      expect(receivedActions.map((message) => message.action)).toEqual([
        { kind: "capture_window_snapshot", allowMessaging: false },
        { kind: "read_selection" },
      ]);

      // Resuming on a newer desktop connection without snapshot capability disables capability
      // and prevents dispatching to the superseded socket.
      const ws2 = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: {
          Authorization: "Bearer admin-secret",
          "x-client-id": "desktop-new",
        },
      } as never);
      const ready2 = new Promise<void>((resolve) => {
        ws2.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.type === "session") resolve();
        });
      });
      await new Promise((resolve) => ws2.addEventListener("open", resolve, { once: true }));
      ws2.send(
        JSON.stringify({
          type: "resume",
          sessionId: "snap-action-sess",
          provider: "openai",
          owner: "desktop",
        }),
      );
      await ready2;
      expect(service.hasDesktopSnapshotCapability(sessionId)).toBe(false);
      const staleDispatch = await service.dispatchDesktopSnapshotAction(sessionId, {
        kind: "read_selection",
      });
      expect(staleDispatch.status).toBe("unavailable");
      expect(receivedActions).toHaveLength(2);
      ws2.close();
      ws.close();
    } finally {
      await service.close();
    }
  });

  test("Ledger.setEventIngestionPolicy supports provisional exclude-then-eligible promotion and SnapshotStore.remove removes by exact snapshotId", () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const snapshots = new SnapshotStore({ maxPerSession: 3 });
    try {
      const epoch = startBoundSession(ledger, "sess-promo", "openai", "desktop", {
        voiceSessionId: "sess-promo",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "t3-promo-1",
        directory: "/tmp",
        providerId: "codex",
        modelId: "gpt-6.1-terra",
        variant: "[]",
        agent: "overseer",
      });
      ledger.appendEvent("sess-promo", epoch, {
        eventId: "u-prov",
        source: "openai",
        ingestionPolicy: "exclude",
        type: "UserTurnFinal",
        payload: { turnId: "u-prov", text: "Deploy the worker" },
      });
      // Provisionally excluded -> absent from context snapshot before promotion.
      const before = ledger.captureContextSnapshot({
        snapshotId: "ctx-before",
        voiceSessionId: "sess-promo",
        connectionEpoch: epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
      });
      expect(JSON.stringify(before.snapshot.dialogue)).not.toContain("Deploy the worker");

      // Promoted to eligible -> now included in context snapshot.
      ledger.setEventIngestionPolicy("u-prov", "eligible");
      const after = ledger.captureContextSnapshot({
        snapshotId: "ctx-after",
        voiceSessionId: "sess-promo",
        connectionEpoch: epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
      });
      expect(JSON.stringify(after.snapshot.dialogue)).toContain("Deploy the worker");

      // SnapshotStore.remove deletes only the targeted snapshotId.
      const s1 = snapshots.put({
        sessionId: "sess-promo",
        ownerId: "desktop-1",
        connectionEpoch: epoch,
        png: VALID_PNG,
        imageWidth: 100,
        imageHeight: 100,
        window: { id: 1, title: "A", ownerName: "AppA", pid: 10 },
      });
      const s2 = snapshots.put({
        sessionId: "sess-promo",
        ownerId: "desktop-1",
        connectionEpoch: epoch,
        png: VALID_PNG,
        imageWidth: 100,
        imageHeight: 100,
        window: { id: 2, title: "B", ownerName: "AppB", pid: 20 },
      });
      expect(snapshots.remove("sess-promo", s1.snapshotId)).toBe(true);
      expect(snapshots.get("sess-promo", s1.snapshotId)).toBeUndefined();
      expect(snapshots.get("sess-promo", s2.snapshotId)?.window.title).toBe("B");
    } finally {
      ledger.close();
    }
  });
});
