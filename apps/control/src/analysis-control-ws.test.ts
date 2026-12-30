import { afterEach, describe, expect, test } from "bun:test";
import { roundTrip, until } from "@overseer/test-support";
import { CameraSessions, type CameraVideoUsageUpdate } from "./camera-sessions.ts";
import { createControlService, type LiveVideoStatsReport } from "./service.ts";
import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorEvent,
  OperatorManagerContract,
  OperatorModelSelection,
  OperatorResult,
  OperatorTarget,
} from "@overseer/operator-contract";
import { emptyAnalysisCompanionLiveSnapshot } from "@overseer/protocol";
import { AnalysisCompanionStateManager } from "./analysis-companion-state.ts";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("Control WebSocket analysis-mode.set", () => {
  test("toggles Analysis Mode over the authenticated control socket and reports errors cleanly", async () => {
    const calls: Array<{
      sessionId: string;
      connectionEpoch: number;
      active: boolean;
      forget?: boolean;
    }> = [];
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer device-token"
          ? { kind: "device", deviceId: "ipad-skadi" }
          : false,
      prepareSession: async () => ({ commit: async () => {}, rollback: async () => {} }),
      setAnalysisMode: async (request) => {
        calls.push(request);
        if (request.active && request.forget) throw new Error("No active call");
        return { active: request.active };
      },
    });
    closers.push(() => service.close());

    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer device-token", "x-client-id": "skadi-client" },
    } as never);
    closers.push(async () => {
      socket.close();
    });

    const replies: Array<Record<string, unknown>> = [];
    let sessionEpoch = 0;
    const ready = Promise.withResolvers<number>();
    const waiters = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
    >();

    socket.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") {
        sessionEpoch = Number(msg.connectionEpoch);
        ready.resolve(sessionEpoch);
      } else if (msg.type === "analysis-mode.result") {
        replies.push(msg);
        const key = String(msg.requestId ?? "");
        const waiter = waiters.get(key);
        if (waiter) {
          waiters.delete(key);
          waiter.resolve(msg);
        }
      }
    });

    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-skadi",
        provider: "openai",
        owner: "android",
      }),
    );
    const epoch = await ready.promise;
    expect(epoch).toBeGreaterThanOrEqual(1);

    const sendAndWait = (payload: Record<string, unknown>) => {
      const key = String(payload.requestId ?? "");
      const deferred = Promise.withResolvers<Record<string, unknown>>();
      waiters.set(key, deferred);
      socket.send(JSON.stringify(payload));
      return deferred.promise;
    };

    const enter = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-1",
      active: true,
    });
    expect(enter).toEqual({
      type: "analysis-mode.result",
      requestId: "req-1",
      ok: true,
      active: true,
    });

    const forgetExit = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-2",
      active: false,
      forget: true,
    });
    expect(forgetExit).toEqual({
      type: "analysis-mode.result",
      requestId: "req-2",
      ok: true,
      active: false,
    });

    const badPayload = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-3",
      active: "yes",
    });
    expect(badPayload).toEqual({
      type: "analysis-mode.result",
      requestId: "req-3",
      ok: false,
      reason: "Invalid analysis mode request",
    });

    const handlerError = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-4",
      active: true,
      forget: true,
    });
    expect(handlerError).toEqual({
      type: "analysis-mode.result",
      requestId: "req-4",
      ok: false,
      reason: "No active call",
    });

    expect(calls).toEqual([
      { sessionId: "sess-skadi", connectionEpoch: epoch, active: true },
      { sessionId: "sess-skadi", connectionEpoch: epoch, active: false, forget: true },
      { sessionId: "sess-skadi", connectionEpoch: epoch, active: true, forget: true },
    ]);
  });

  test("rejects superseded connections and unavailable handlers cleanly", async () => {
    let calls = 0;
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      setAnalysisMode: async ({ active }) => {
        calls += 1;
        return { active };
      },
    });
    closers.push(() => service.close());

    const openSocket = async (clientId: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { Authorization: "Bearer admin", "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        socket.close();
      });
      const ready = Promise.withResolvers<number>();
      const waiters = new Map<
        string,
        ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
      >();
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") ready.resolve(Number(msg.connectionEpoch));
        else if (msg.type === "analysis-mode.result") {
          const waiter = waiters.get(String(msg.requestId ?? ""));
          if (waiter) {
            waiters.delete(String(msg.requestId ?? ""));
            waiter.resolve(msg);
          }
        }
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "sess-epoch",
          provider: "openai",
          owner: "desktop",
        }),
      );
      await ready.promise;
      return {
        sendAndWait(payload: Record<string, unknown>) {
          const deferred = Promise.withResolvers<Record<string, unknown>>();
          waiters.set(String(payload.requestId ?? ""), deferred);
          socket.send(JSON.stringify(payload));
          return deferred.promise;
        },
      };
    };

    const first = await openSocket("client-1");
    // Another connection holds the session, and the first is not closed yet. Its toggle must fail
    // without invoking setAnalysisMode.
    service.ledger.beginConnection("sess-epoch", "openai", "desktop");
    const staleResult = await first.sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-stale",
      active: true,
    });
    expect(staleResult.ok).toBe(false);
    expect(staleResult.requestId).toBe("req-stale");
    expect(typeof staleResult.reason).toBe("string");
    expect(calls).toBe(0);

    const second = await openSocket("client-2");
    const secondResult = await second.sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-second",
      active: true,
    });
    expect(secondResult).toEqual({
      type: "analysis-mode.result",
      requestId: "req-second",
      ok: true,
      active: true,
    });
    expect(calls).toBe(1);

    // Also verify daemon without setAnalysisMode handler replies cleanly.
    const unavailableService = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
    });
    closers.push(() => unavailableService.close());
    const unavailSocket = new WebSocket(`ws://127.0.0.1:${unavailableService.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "client-3" },
    } as never);
    closers.push(async () => {
      unavailSocket.close();
    });
    const unavailReady = Promise.withResolvers<number>();
    const unavailReply = Promise.withResolvers<Record<string, unknown>>();
    unavailSocket.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") unavailReady.resolve(Number(msg.connectionEpoch));
      else if (msg.type === "analysis-mode.result") unavailReply.resolve(msg);
    });
    await new Promise((resolve) => unavailSocket.addEventListener("open", resolve, { once: true }));
    unavailSocket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-unavail",
        provider: "openai",
        owner: "desktop",
      }),
    );
    await unavailReady.promise;
    unavailSocket.send(
      JSON.stringify({
        type: "analysis-mode.set",
        requestId: "req-unavail",
        active: true,
      }),
    );
    expect(await unavailReply.promise).toEqual({
      type: "analysis-mode.result",
      requestId: "req-unavail",
      ok: false,
      reason: "Analysis mode is not available on this daemon",
    });
    expect(first).toBeDefined();
  });
});

test("owner speech and a hold require the current control owner, including on phone calls", async () => {
  const reports: unknown[] = [];
  const holds: unknown[] = [];
  const service = createControlService({
    port: 0,
    authenticate: (request) =>
      request.headers.get("authorization") === "Bearer device-token"
        ? { kind: "device", deviceId: "phone" }
        : { kind: "admin" },
    prepareSession: async () => ({ commit: async () => {}, rollback: async () => {} }),
    onOwnerSpeech: (report) => reports.push(report),
    onPhoneHold: (report) => holds.push(report),
  });
  closers.push(() => service.close());
  for (const [sessionId, owner, token, sessionChannel] of [
    ["microphone", "desktop", "admin", "standard"],
    ["mobile", "android", "device", "standard"],
    ["line", "desktop", "admin", "phone_call"],
    ["mismatch", "android", "admin", "standard"],
  ]) {
    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: `Bearer ${token}-token`, "x-client-id": "test-client" },
    } as never);
    closers.push(async () => {
      socket.close();
    });
    const ready = Promise.withResolvers<{
      connectionEpoch: number;
      ownerSpeech?: number;
      phoneHold?: number;
    }>();
    const ownerSpeech = sessionId === "mismatch" ? undefined : 1;
    const phoneHold = sessionId === "line" ? 1 : undefined;
    socket.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data));
      if (msg.type === "session") ready.resolve(msg);
      if (msg.type === "error") ready.reject(new Error("session rejected"));
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId,
        provider: "openai",
        owner,
        sessionChannel,
        ownerSpeech,
        phoneHold,
      }),
    );
    const ack = await ready.promise;
    expect(ack.ownerSpeech).toBe(ownerSpeech);
    expect(ack.phoneHold).toBe(phoneHold);
    const { connectionEpoch } = ack;
    const frame = {
      type: "client.owner-speech",
      sessionId,
      connectionEpoch,
      phase: "end",
      atMs: 2000,
      detectedAtMs: 2300,
    };
    const before = [...reports];
    const heldBefore = [...holds];
    const hold = { type: "client.phone-hold", sessionId, connectionEpoch, onHold: true };
    for (const extra of [
      { text: "private" },
      { sessionId: "wrong" },
      { connectionEpoch: connectionEpoch + 1 },
      {},
    ])
      for (const message of [frame, hold]) socket.send(JSON.stringify({ ...message, ...extra }));
    await roundTrip(socket);
    expect(holds).toEqual(sessionId === "mismatch" ? heldBefore : [...heldBefore, hold]);
    expect(reports).toEqual(sessionId === "mismatch" ? before : [...before, frame]);
  }
});

describe("Control WebSocket client.live_video.stats fencing, schema, and lifecycle cleanup", () => {
  test("fences superseded epochs and non-owning principals, rejects malformed payloads, and clears on camera disable and call teardown", async () => {
    let cameraOn = true;
    let cameraClosed = 0;
    const endedCalls: Array<{ sessionId: string; connectionEpoch: number }> = [];
    const service = createControlService({
      port: 0,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin-token") return { kind: "admin" };
        if (auth === "Bearer device-token") return { kind: "device", deviceId: "phone-1" };
        return false;
      },
      prepareSession: async () => ({ commit: async () => {}, rollback: async () => {} }),
      camera: {
        frame: () => true,
        isOn: () => cameraOn,
        stop: () => {
          cameraOn = false;
        },
        closeConnection: () => {},
        closeAll: () => {
          cameraOn = false;
          cameraClosed += 1;
        },
      },
      canStartCamera: () => true,
      endOpenAiCall: async (request) => {
        endedCalls.push({
          sessionId: request.sessionId,
          connectionEpoch: request.connectionEpoch,
        });
        return { closed: true };
      },
    });
    closers.push(() => service.close());

    const openDesktop = async (
      clientId: string,
      sessionId: string,
      owner: "desktop" | "android" = "desktop",
      token = "admin-token",
      mode: "start" | "resume" = "start",
    ) => {
      const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { Authorization: `Bearer ${token}`, "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        socket.close();
      });
      const ready = Promise.withResolvers<number>();
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") ready.resolve(Number(msg.connectionEpoch));
        else if (msg.type === "error") ready.reject(new Error(String(msg.message ?? "ws error")));
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: mode,
          sessionId,
          provider: "openai",
          owner,
        }),
      );
      const epoch = await ready.promise;
      return { socket, epoch };
    };

    const sessionId = "sess-video-fence";
    const first = await openDesktop("desktop-1", sessionId, "desktop", "admin-token");
    const validStats = {
      bytesSent: 120_000,
      framesEncoded: 45,
      framesSent: 44,
      fps: 15.2,
      codec: "video/H264",
      currentDirection: "sendonly",
    };

    // Valid telemetry is stored and exposed via inspectLiveVideo.
    first.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "camera",
        stats: validStats,
      }),
    );
    await roundTrip(first.socket);
    expect(service.inspectLiveVideo(sessionId)).toMatchObject({
      sessionId,
      activeSource: "camera",
      outboundWebRtc: {
        bytesSent: 120_000,
        framesEncoded: 45,
        framesSent: 44,
        fps: 15.2,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });

    // Malformed payloads (negative numbers, invalid direction, non-MIME codec, invalid source, extra keys)
    // must be dropped without clobbering existing valid telemetry.
    const malformedPayloads = [
      {
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "camera",
        stats: { ...validStats, bytesSent: -10 },
      },
      {
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "camera",
        stats: { ...validStats, currentDirection: "arbitrary-direction" },
      },
      {
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "camera",
        stats: { ...validStats, codec: "not a mime" },
      },
      {
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "bogus-source",
        stats: validStats,
      },
      {
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "screen",
        stats: validStats,
        spoofedField: true,
      },
    ];
    for (const bad of malformedPayloads) {
      first.socket.send(JSON.stringify(bad));
    }
    await roundTrip(first.socket);
    expect(service.inspectLiveVideo(sessionId)).toMatchObject({
      activeSource: "camera",
      outboundWebRtc: {
        bytesSent: 120_000,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });

    // A second desktop socket resumes the session (new epoch); the superseded first socket
    // must NOT overwrite or erase epoch 2's telemetry.
    const second = await openDesktop("desktop-2", sessionId, "desktop", "admin-token", "resume");
    expect(second.epoch).toBeGreaterThan(first.epoch);

    second.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: second.epoch,
        activeSource: "screen",
        stats: { ...validStats, bytesSent: 500_000 },
      }),
    );
    await roundTrip(second.socket);

    // Neither the late close of the first socket nor its epoch changes that.
    if (first.socket.readyState !== WebSocket.CLOSED)
      await new Promise((resolve) => first.socket.addEventListener("close", resolve));
    second.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "camera",
        stats: { ...validStats, bytesSent: 1 },
      }),
    );
    await roundTrip(second.socket);
    expect(service.inspectLiveVideo(sessionId)).toMatchObject({
      activeSource: "screen",
      outboundWebRtc: { bytesSent: 500_000 },
    });

    // Non-owning principal mismatch: an admin socket started with owner "android" cannot write telemetry.
    const mismatchSession = "sess-principal-mismatch";
    const mismatched = await openDesktop(
      "admin-as-android",
      mismatchSession,
      "android",
      "admin-token",
    );
    mismatched.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: mismatchSession,
        connectionEpoch: mismatched.epoch,
        activeSource: "screen",
        stats: validStats,
      }),
    );
    await roundTrip(mismatched.socket);
    expect(service.inspectLiveVideo(mismatchSession).outboundWebRtc).toBeNull();

    // Global camera disable clears camera entries in liveVideoTelemetry while preserving screen share.
    const camSession = "sess-camera-disable";
    const camConn = await openDesktop("desktop-cam", camSession, "desktop", "admin-token");
    camConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: camSession,
        connectionEpoch: camConn.epoch,
        activeSource: "camera",
        stats: { ...validStats, bytesSent: 77_000 },
      }),
    );
    await roundTrip(camConn.socket);
    expect(service.inspectLiveVideo(camSession).outboundWebRtc?.bytesSent).toBe(77_000);

    const base = `http://127.0.0.1:${service.port}/v1`;
    const adminHeaders = {
      Authorization: "Bearer admin-token",
      "Content-Type": "application/json",
    };
    const disableRes = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(cameraClosed).toBe(1);
    expect(service.inspectLiveVideo(camSession)).toMatchObject({
      activeSource: "none",
      cameraActive: false,
      latestFrame: null,
      outboundWebRtc: null,
    });
    // Screen-share session remains intact across camera disable.
    expect(service.inspectLiveVideo(sessionId)).toMatchObject({
      activeSource: "screen",
      outboundWebRtc: { bytesSent: 500_000 },
    });

    // DELETE /v1/openai/calls clears liveVideoTelemetry for that (sessionId, connectionEpoch)
    // even while the control WS remains open.
    const teardownRes = await fetch(`${base}/openai/calls`, {
      method: "DELETE",
      headers: adminHeaders,
      body: JSON.stringify({ sessionId, connectionEpoch: second.epoch }),
    });
    expect(teardownRes.status).toBe(200);
    expect(endedCalls).toEqual([{ sessionId, connectionEpoch: second.epoch }]);
    expect(service.inspectLiveVideo(sessionId)).toMatchObject({
      activeSource: "none",
      outboundWebRtc: null,
    });
  });

  test("wires client.live_video.stats end-to-end into CameraSessions -> onVideoSeconds for camera & screen-only calls and fences same-epoch swapGeneration", async () => {
    let clock = 1_000;
    const activeProviderBySession = new Map<string, string>([
      ["sess-cam-e2e", "ps-cam-1"],
      ["sess-screen-e2e", "ps-screen-1"],
    ]);
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const forwardedReports: LiveVideoStatsReport[] = [];

    const cameras = new CameraSessions({
      note: () => true,
      now: () => clock,
      providerSessionId: (sid) => activeProviderBySession.get(sid),
      videoMeterFlushMs: 5_000,
      onVideoSeconds: (update) => usageUpdates.push(update),
    });

    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-token" ? { kind: "admin" } : false,
      prepareSession: async () => ({ commit: async () => {}, rollback: async () => {} }),
      camera: cameras,
      canStartCamera: () => true,
      onLiveVideoStats: (report) => {
        forwardedReports.push(report);
        cameras.recordLiveVideoStats({
          sessionId: report.sessionId,
          providerSessionId: activeProviderBySession.get(report.sessionId),
          connectionEpoch: report.connectionEpoch,
          ...(report.swapGeneration !== undefined ? { swapGeneration: report.swapGeneration } : {}),
          activeSource: report.activeSource,
          stats: report.outboundWebRtc,
        });
      },
      endOpenAiCall: async () => ({ closed: true }),
    });
    closers.push(async () => {
      await service.close();
      cameras.closeAll();
    });

    const openDesktop = async (clientId: string, sessionId: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { Authorization: "Bearer admin-token", "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        socket.close();
      });
      const ready = Promise.withResolvers<number>();
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") ready.resolve(Number(msg.connectionEpoch));
        else if (msg.type === "error") ready.reject(new Error(String(msg.message ?? "ws error")));
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
        }),
      );
      const epoch = await ready.promise;
      return { socket, epoch };
    };

    // 1) Screen-only call (camera OFF, screen share ON): records video_active_seconds & isVideoTransmitting=true.
    const screenConn = await openDesktop("desktop-screen", "sess-screen-e2e");
    screenConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-screen-e2e",
        connectionEpoch: screenConn.epoch,
        swapGeneration: 0,
        activeSource: "screen",
        stats: {
          bytesSent: 40_000,
          framesEncoded: 10,
          framesSent: 10,
          fps: 10,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(screenConn.socket);
    expect(cameras.isOn("sess-screen-e2e")).toBe(false);
    expect(cameras.isVideoTransmitting("sess-screen-e2e")).toBe(true);

    clock = 9_000;
    screenConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-screen-e2e",
        connectionEpoch: screenConn.epoch,
        swapGeneration: 0,
        activeSource: "screen",
        stats: {
          bytesSent: 240_000,
          framesEncoded: 90,
          framesSent: 90,
          fps: 10,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(screenConn.socket);
    expect(
      usageUpdates.some((u) => u.sessionId === "sess-screen-e2e" && u.source === "screen"),
    ).toBe(true);
    expect(cameras.videoActiveSeconds("sess-screen-e2e", "ps-screen-1")).toBeCloseTo(8, 3);
    expect(service.inspectLiveVideo("sess-screen-e2e")).toMatchObject({
      sessionId: "sess-screen-e2e",
      activeSource: "screen",
      cameraActive: false,
      videoTransmitting: true,
      diagnosis: "transmitted_unverified_perception",
      estimatedVideoActiveSeconds: 8,
      outboundWebRtc: {
        bytesSent: 240_000,
        framesSent: 90,
        outboundProgressing: true,
      },
    });

    // Stop report (activeSource: null) is forwarded and stops video transmitting cleanly.
    clock = 10_000;
    screenConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-screen-e2e",
        connectionEpoch: screenConn.epoch,
        swapGeneration: 0,
        activeSource: null,
        stats: null,
      }),
    );
    await roundTrip(screenConn.socket);
    expect(forwardedReports.at(-1)).toMatchObject({
      sessionId: "sess-screen-e2e",
      activeSource: "none",
      outboundWebRtc: null,
      swapGeneration: 0,
    });
    expect(cameras.isVideoTransmitting("sess-screen-e2e")).toBe(false);

    // 2) Live camera call + same-epoch Analysis swap fencing over real WS.
    clock = 20_000;
    const camConn = await openDesktop("desktop-cam-swap", "sess-cam-e2e");
    camConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 0,
        activeSource: "camera",
        stats: {
          bytesSent: 60_000,
          framesEncoded: 15,
          framesSent: 15,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(camConn.socket);

    clock = 28_000;
    camConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 0,
        activeSource: "camera",
        stats: {
          bytesSent: 300_000,
          framesEncoded: 135,
          framesSent: 135,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(camConn.socket);
    expect(usageUpdates.some((u) => u.sessionId === "sess-cam-e2e" && u.source === "camera")).toBe(
      true,
    );
    expect(cameras.videoActiveSeconds("sess-cam-e2e", "ps-cam-1")).toBeCloseTo(8, 3);

    // Perform same-epoch Analysis swap to ps-cam-2 (swapGeneration 1).
    clock = 29_000;
    cameras.beginAnalysisSwap("sess-cam-e2e", { reason: "analysis-enter", swapGeneration: 1 });
    activeProviderBySession.set("sess-cam-e2e", "ps-cam-2");
    cameras.completeAnalysisSwap("sess-cam-e2e", "ps-cam-2", { swapGeneration: 1 });

    // Fresh post-swap counters arrive with swapGeneration: 1.
    clock = 30_000;
    camConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 1,
        activeSource: "camera",
        stats: {
          bytesSent: 25_000,
          framesEncoded: 6,
          framesSent: 6,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(camConn.socket);

    clock = 36_000;
    camConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 1,
        activeSource: "camera",
        stats: {
          bytesSent: 125_000,
          framesEncoded: 96,
          framesSent: 96,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(camConn.socket);
    expect(cameras.videoActiveSeconds("sess-cam-e2e", "ps-cam-2")).toBeCloseTo(6, 3);

    // Delayed old-leg packet (swapGeneration: 0, high counters, screen source) arrives AFTER swap!
    // Also send malformed swapGeneration payloads (-1, 1.5, "1") -> all must be rejected/dropped cleanly.
    clock = 37_000;
    for (const staleOrInvalid of [
      {
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 0,
        activeSource: "screen",
        stats: {
          bytesSent: 999_000,
          framesEncoded: 400,
          framesSent: 400,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      },
      {
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: -1,
        activeSource: "screen",
        stats: {
          bytesSent: 888_000,
          framesEncoded: 300,
          framesSent: 300,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      },
      {
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 1.5,
        activeSource: "screen",
        stats: null,
      },
      {
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: "1",
        activeSource: "screen",
        stats: null,
      },
    ]) {
      camConn.socket.send(JSON.stringify(staleOrInvalid));
    }
    await roundTrip(camConn.socket);

    // Verify ZERO counter/source corruption and ZERO double-billing.
    expect(service.inspectLiveVideo("sess-cam-e2e")).toMatchObject({
      sessionId: "sess-cam-e2e",
      activeSource: "camera",
      videoTransmitting: true,
      diagnosis: "transmitted_unverified_perception",
      outboundWebRtc: {
        bytesSent: 125_000,
        framesSent: 96,
        outboundProgressing: true,
      },
      preSwapSnapshot: {
        previousProviderSessionId: "ps-cam-1",
        source: "camera",
        bytesSent: 300_000,
      },
    });
    expect(cameras.videoActiveSeconds("sess-cam-e2e", "ps-cam-1")).toBeCloseTo(9, 3);
    expect(cameras.videoActiveSeconds("sess-cam-e2e", "ps-cam-2")).toBeCloseTo(7, 3);

    // P2 #6: Uploading a camera frame AFTER swapGeneration: 1 MUST preserve liveVideoTelemetry.swapGeneration
    // so a delayed swapGeneration: 0 stats packet cannot overwrite post-swap telemetry.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const luma = new Uint8Array(64).fill(128);
    const frameBody = new Uint8Array(luma.length + jpeg.length);
    frameBody.set(luma, 0);
    frameBody.set(jpeg, luma.length);
    const frameUpload = await fetch(
      `http://127.0.0.1:${service.port}/v1/sessions/${encodeURIComponent("sess-cam-e2e")}/camera`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-token",
          "x-client-id": "desktop-cam-swap",
          "x-connection-epoch": String(camConn.epoch),
          "x-camera-id": "cam-post-swap-1",
          "x-frame-at-ms": "200",
          "x-frame-size": "640x480",
          "x-luma-size": "8x8",
        },
        body: frameBody,
      },
    );
    expect(frameUpload.status).toBe(204);

    // Now send a delayed swapGeneration: 0 packet -> must still be rejected by both service & camera!
    clock = 39_000;
    camConn.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-cam-e2e",
        connectionEpoch: camConn.epoch,
        swapGeneration: 0,
        activeSource: "screen",
        stats: {
          bytesSent: 777_000,
          framesEncoded: 300,
          framesSent: 300,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(camConn.socket);
    expect(service.inspectLiveVideo("sess-cam-e2e")).toMatchObject({
      activeSource: "camera",
      outboundWebRtc: { bytesSent: 125_000, framesSent: 96 },
    });
  });

  test("P2 #7: cameraCapable=false (OVERSEER_CAMERA=0) disables camera endpoints while keeping screen-only metering and videoTransmitting active", async () => {
    let clock = 1_000;
    const usageUpdates: Array<{ sessionId: string; videoActiveSeconds: number; source?: string }> =
      [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-nocam-1",
      now: () => clock,
      videoMeterFlushMs: 1_000,
      onVideoSeconds: (update) => {
        usageUpdates.push({
          sessionId: update.sessionId,
          videoActiveSeconds: update.videoActiveSeconds,
          source: update.source,
        });
      },
    });
    const service = createControlService({
      port: 0,
      camera: cameras,
      cameraCapable: false,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
    });
    closers.push(() => service.close());

    // Camera endpoints MUST still report unavailable / camera_capable: false!
    const camAvail = await fetch(`http://127.0.0.1:${service.port}/v1/camera`, {
      headers: { Authorization: "Bearer local-token" },
    });
    expect(await camAvail.json()).toEqual({ available: false });

    const camSettings = await fetch(`http://127.0.0.1:${service.port}/v1/settings/camera`, {
      headers: { Authorization: "Bearer local-token" },
    });
    expect(await camSettings.json()).toMatchObject({ camera_capable: false });

    const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer local-token", "x-client-id": "desktop-nocam" },
    } as never);
    closers.push(async () => ws.close());
    const ready = Promise.withResolvers<number>();
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as { type?: string; connectionEpoch?: number };
      if (msg.type === "session" && typeof msg.connectionEpoch === "number") {
        ready.resolve(msg.connectionEpoch);
      }
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-nocam-screen",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const epoch = await ready.promise;

    // Camera frame upload MUST return 404.
    const camPost = await fetch(
      `http://127.0.0.1:${service.port}/v1/sessions/sess-nocam-screen/camera`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer local-token",
          "x-client-id": "desktop-nocam",
          "x-connection-epoch": String(epoch),
          "x-camera-id": "cam-disabled-1",
        },
        body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      },
    );
    expect(camPost.status).toBe(404);

    // Screen-only stats MUST still flip isVideoTransmitting and meter onVideoSeconds!
    ws.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-nocam-screen",
        connectionEpoch: epoch,
        swapGeneration: 0,
        activeSource: "screen",
        stats: {
          bytesSent: 20_000,
          framesEncoded: 8,
          framesSent: 8,
          fps: 10,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(ws);
    clock = 6_000;
    ws.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId: "sess-nocam-screen",
        connectionEpoch: epoch,
        swapGeneration: 0,
        activeSource: "screen",
        stats: {
          bytesSent: 90_000,
          framesEncoded: 40,
          framesSent: 40,
          fps: 10,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      }),
    );
    await roundTrip(ws);
    expect(cameras.isVideoTransmitting("sess-nocam-screen")).toBe(true);
    expect(cameras.videoActiveSeconds("sess-nocam-screen", "ps-nocam-1")).toBeCloseTo(5, 3);
    expect(
      usageUpdates.some((u) => u.sessionId === "sess-nocam-screen" && u.source === "screen"),
    ).toBe(true);
    expect(service.inspectLiveVideo("sess-nocam-screen")).toMatchObject({
      activeSource: "screen",
      cameraActive: false,
      videoTransmitting: true,
      estimatedVideoActiveSeconds: 5,
    });
  });
});

describe("Control WebSocket analysis-mode.select fencing and disconnect teardown", () => {
  test("accepts owning client selection, pushes refreshed companion snapshot, rejects non-owners/stale epochs, and clears on disconnect", async () => {
    const companion = new AnalysisCompanionStateManager({
      providers: {
        getLive: () => ({ ...emptyAnalysisCompanionLiveSnapshot(), register: "focused" }),
        listTurns: () => [
          {
            turnId: "turn-1",
            turnSeq: 1,
            localTime: "7:10 PM",
            heardExcerpt: "Why did click fail?",
            status: "completed",
          },
          {
            turnId: "turn-2",
            turnSeq: 2,
            localTime: "7:11 PM",
            heardExcerpt: "Check desktop mode",
            status: "completed",
          },
        ],
        getTurn: (_sid, turnId) => ({
          turnId,
          turnSeq: turnId === "turn-1" ? 1 : 2,
          localTime: "7:10 PM",
          heardTranscript: turnId === "turn-1" ? "Why did click fail?" : "Check desktop mode",
          status: "completed",
          decisions: [],
          toolExecutions: [],
        }),
        getContextAtTurn: (_sid, turnId) => ({
          turnId,
          instructionCategories: [],
          taskTimings: [],
          grounding: "grounded",
          provenance: "observed",
        }),
      },
    });
    const actions: string[] = [];
    const disconnected: Array<{ sessionId: string; connectionEpoch: number }> = [];

    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-token" ? { kind: "admin" } : false,
      runAnalysisAction: async (request) => {
        actions.push(request.action.kind);
        return { ok: true };
      },
      selectAnalysisCompanion: (request) =>
        companion.selectFromClient(request.sessionId, {
          connectionEpoch: request.connectionEpoch,
          analysisEpoch: request.analysisEpoch,
          turnId: request.turnId,
          ...(request.view !== undefined ? { view: request.view } : {}),
          isOwner: request.isOwner,
        }),
      onAnalysisCompanionDisconnect: (info) => {
        disconnected.push(info);
        companion.exit(info.sessionId, { expectedConnectionEpoch: info.connectionEpoch });
      },
    });
    closers.push(() => service.close());

    const openClient = async (
      clientId: string,
      owner: "desktop" | "android",
      mode: "start" | "resume" = "start",
    ) => {
      const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { Authorization: "Bearer admin-token", "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        socket.close();
      });
      const ready = Promise.withResolvers<number>();
      const selectWaiters = new Map<
        string,
        ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
      >();
      const companionMessages: Array<Record<string, unknown>> = [];
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") ready.resolve(Number(msg.connectionEpoch));
        else if (msg.type === "analysis-mode.companion") companionMessages.push(msg);
        else if (
          msg.type === "analysis-mode.select.result" ||
          msg.type === "analysis-mode.action.result"
        ) {
          const waiter = selectWaiters.get(String(msg.requestId ?? ""));
          if (waiter) {
            selectWaiters.delete(String(msg.requestId ?? ""));
            waiter.resolve(msg);
          }
        }
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: mode,
          sessionId: "sess-comp-ws",
          provider: "openai",
          owner,
        }),
      );
      const epoch = await ready.promise;
      return {
        socket,
        epoch,
        companionMessages,
        sendSelect(payload: Record<string, unknown>) {
          const deferred = Promise.withResolvers<Record<string, unknown>>();
          selectWaiters.set(String(payload.requestId ?? ""), deferred);
          socket.send(JSON.stringify(payload));
          return deferred.promise;
        },
      };
    };

    const ownerConn = await openClient("desktop-owner", "desktop");
    const entered = await companion.enter("sess-comp-ws", {
      connectionEpoch: ownerConn.epoch,
      analysisEpoch: 2,
      isOwner: true,
    });
    expect(entered?.active).toBe(true);
    service.broadcastAnalysisCompanion("sess-comp-ws", entered!);
    await roundTrip(ownerConn.socket);
    expect(ownerConn.companionMessages.at(-1)).toMatchObject({
      type: "analysis-mode.companion",
      active: true,
      selectedTurnId: "turn-2",
    });

    const staleEpochRes = await ownerConn.sendSelect({
      type: "analysis-mode.select",
      requestId: "sel-stale",
      analysisEpoch: 1,
      turnId: "turn-1",
      view: "inspector",
    });
    expect(staleEpochRes).toMatchObject({ requestId: "sel-stale", ok: false });

    const okRes = await ownerConn.sendSelect({
      type: "analysis-mode.select",
      requestId: "sel-ok",
      analysisEpoch: 2,
      turnId: "turn-1",
      view: "inspector",
    });
    expect(okRes).toMatchObject({ requestId: "sel-ok", ok: true, revision: 2 });
    await roundTrip(ownerConn.socket);
    expect(ownerConn.companionMessages.at(-1)).toMatchObject({
      type: "analysis-mode.companion",
      selectedTurnId: "turn-1",
      selectedView: "inspector",
      selectionSource: "user",
      revision: 2,
    });

    const action = {
      type: "analysis-mode.action",
      requestId: "act-1",
      sessionId: "sess-comp-ws",
      connectionEpoch: ownerConn.epoch,
      turnId: "turn-1",
      analysisEpoch: 2,
      revision: 2,
      action: { kind: "simulate_policy", decisionId: "decision-1", threshold: 0.9 },
    };
    for (const invalid of [
      { sessionId: "other" },
      { connectionEpoch: ownerConn.epoch + 1 },
      { action: { kind: "execute" } },
      { action: { ...action.action, threshold: 1.1 } },
      { action: { ...action.action, tool: "shell" } },
    ]) {
      expect(await ownerConn.sendSelect({ ...action, ...invalid })).toMatchObject({
        ok: false,
        type: "analysis-mode.action.result",
      });
    }
    expect(await ownerConn.sendSelect(action)).toMatchObject({
      ok: true,
      type: "analysis-mode.action.result",
    });
    expect(actions).toEqual(["simulate_policy"]);

    const mismatched = await openClient("admin-as-android", "android", "resume");
    service.broadcastAnalysisCompanion("sess-comp-ws", {
      ...entered!,
      connectionEpoch: mismatched.epoch,
    });
    expect(
      await mismatched.sendSelect({ ...action, connectionEpoch: mismatched.epoch }),
    ).toMatchObject({ ok: false });
    expect(actions).toEqual(["simulate_policy"]);
    const mismatchRes = await mismatched.sendSelect({
      type: "analysis-mode.select",
      requestId: "sel-mismatch",
      analysisEpoch: 2,
      turnId: "turn-2",
    });
    expect(mismatched.companionMessages.map((frame) => frame.revision)).toEqual([]);
    expect(mismatchRes).toMatchObject({
      requestId: "sel-mismatch",
      ok: false,
      reason: "Analysis companion selection is restricted to the owning principal",
    });

    ownerConn.socket.close();
    await until(() => !companion.isActive("sess-comp-ws"), "the end of the companion");
    expect(disconnected.some((item) => item.sessionId === "sess-comp-ws")).toBe(true);
    expect(companion.isActive("sess-comp-ws")).toBe(false);
  });

  test("same-call control reconnect re-initializes companion for new connectionEpoch and reports real boundToolCount (S5, S6)", async () => {
    const model: OperatorModelSelection = {
      instanceId: "codex",
      model: "gpt-6.1-terra",
      options: [],
    };
    const fakeOperator: OperatorContract = {
      target: { projectId: "/project", threadId: "op-1", model },
      async dispatch(action: OperatorAction): Promise<OperatorResult> {
        return { kind: "accepted", commandId: action.commandId };
      },
      async reconcile() {
        return undefined;
      },
      async events(): Promise<AsyncIterable<OperatorEvent>> {
        return {
          [Symbol.asyncIterator]: () => ({
            async next() {
              return { done: true as const, value: undefined };
            },
          }),
        };
      },
    };
    const operators: OperatorManagerContract = {
      async create() {
        return fakeOperator;
      },
      async bind() {
        return fakeOperator;
      },
      async discard() {},
      async settleWhenIdle() {},
      async deleteTarget(target: OperatorTarget) {
        return { kind: "verified-absent" as const, target };
      },
      async catalog(): Promise<OperatorCatalog> {
        return {
          providers: [
            {
              instanceId: "codex",
              displayName: "Codex",
              models: [{ id: model.model, label: "Terra", options: [] }],
            },
          ],
        };
      },
    };

    let analysisActive = false;
    const ledger = new Ledger(":memory:");
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-token" ? { kind: "admin" } : false,
      openAiRealtime: {
        async createCall({ voiceSessionId }) {
          return { providerSessionId: `live-${voiceSessionId}`, answerSdp: "v=0" };
        },
        async waitUntilConnected() {},
        async sendFunctionOutput() {},
        closeCall() {},
        closeAll() {},
        isAnalysisMode() {
          return analysisActive;
        },
        setAnalysisMode(_sid, active) {
          analysisActive = active;
          return true;
        },
        callStateSnapshot() {
          return {
            analysisMode: analysisActive,
            standby: false,
            register: "task",
            liveContextUsageRatio: 0.4,
            voiceTriggers: {
              assistantName: "Kate",
              decidedBy: "turn_judge" as const,
              recentEvaluations: [],
            },
          };
        },
      },
    });
    closers.push(async () => {
      await runtime.close();
      ledger.close();
    });

    const connectControl = async (
      mode: "start" | "resume",
      clientId: string,
      owner = "desktop",
    ) => {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
        headers: { Authorization: "Bearer admin-token", "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        socket.close();
      });
      const ready = Promise.withResolvers<number>();
      const companionFrames: Array<Record<string, unknown>> = [];
      const selectWaiters = new Map<
        string,
        ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
      >();
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") ready.resolve(Number(msg.connectionEpoch));
        else if (msg.type === "error") ready.reject(new Error(JSON.stringify(msg)));
        else if (msg.type === "analysis-mode.companion") companionFrames.push(msg);
        else if (msg.type === "analysis-mode.select.result") {
          const waiter = selectWaiters.get(String(msg.requestId ?? ""));
          if (waiter) {
            selectWaiters.delete(String(msg.requestId ?? ""));
            waiter.resolve(msg);
          }
        }
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: mode,
          sessionId: "sess-reconnect-s5",
          provider: "openai",
          owner,
        }),
      );
      const epoch = await ready.promise;
      return {
        socket,
        epoch,
        companionFrames,
        sendSelect(payload: Record<string, unknown>) {
          const deferred = Promise.withResolvers<Record<string, unknown>>();
          selectWaiters.set(String(payload.requestId ?? ""), deferred);
          socket.send(JSON.stringify(payload));
          return deferred.promise;
        },
      };
    };

    const conn1 = await connectControl("start", "desktop-1");
    const callRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: {
        Authorization: "Bearer admin-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "sess-reconnect-s5",
        connectionEpoch: conn1.epoch,
        sdp: "v=0\r\n",
      }),
    });
    expect(callRes.status).toBe(200);

    analysisActive = true;
    runtime.recordVoiceAnalysisMode({
      voiceSessionId: "sess-reconnect-s5",
      providerSessionId: "live-sess-reconnect-s5",
      eventId: "enter-1",
      active: true,
      forget: false,
      source: "ui",
    });
    await until(() => conn1.companionFrames.at(-1)?.active, "the companion");

    const firstFrame = conn1.companionFrames.at(-1) as
      | {
          active: boolean;
          connectionEpoch: number;
          analysisEpoch: number;
          live: { boundToolCount: number };
        }
      | undefined;
    expect(firstFrame?.active).toBe(true);
    expect(firstFrame?.connectionEpoch).toBe(conn1.epoch);
    expect(firstFrame?.live.boundToolCount).toBeGreaterThan(0);

    conn1.socket.close();
    await until(
      () => !runtime.analysisCompanion.isActive("sess-reconnect-s5"),
      "the end of the companion",
    );
    expect(runtime.analysisCompanion.isActive("sess-reconnect-s5")).toBe(false);

    const conn2 = await connectControl("resume", "desktop-1");
    expect(conn2.epoch).toBeGreaterThan(conn1.epoch);
    await until(() => conn2.companionFrames.at(-1)?.active, "the companion again");

    expect(runtime.analysisCompanion.isActive("sess-reconnect-s5")).toBe(true);
    const resumedFrame = conn2.companionFrames.at(-1) as
      | {
          active: boolean;
          connectionEpoch: number;
          analysisEpoch: number;
          live: { boundToolCount: number };
        }
      | undefined;
    expect(resumedFrame?.active).toBe(true);
    expect(resumedFrame?.connectionEpoch).toBe(conn2.epoch);
    expect(resumedFrame?.live.boundToolCount).toBeGreaterThan(0);

    const selectAfterReconnect = await conn2.sendSelect({
      type: "analysis-mode.select",
      requestId: "req-after-reconnect",
      analysisEpoch: resumedFrame!.analysisEpoch,
      turnId: null,
      view: "live",
    });
    expect(selectAfterReconnect).toMatchObject({
      requestId: "req-after-reconnect",
      ok: true,
    });
    conn2.socket.close();
    await until(
      () => !runtime.analysisCompanion.isActive("sess-reconnect-s5"),
      "the end of the companion",
    );
    const mismatch = await connectControl("resume", "desktop-1", "android");
    expect(
      await mismatch.sendSelect({
        type: "analysis-mode.select",
        requestId: "denied",
        analysisEpoch: resumedFrame!.analysisEpoch,
        turnId: null,
        view: "live",
      }),
    ).toMatchObject({ ok: false });
    runtime.notifyAnalysisReadoutReady({
      voiceSessionId: "sess-reconnect-s5",
      providerSessionId: "live-sess-reconnect-s5",
      querySeq: 1,
      analysisEpoch: resumedFrame!.analysisEpoch,
    });
    await roundTrip(mismatch.socket);
    expect(mismatch.companionFrames.map((frame) => frame.revision)).toEqual([]);
    expect(runtime.analysisCompanion.isActive("sess-reconnect-s5")).toBe(false);
  });
});
