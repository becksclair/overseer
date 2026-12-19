import { afterEach, describe, expect, test } from "bun:test";
import { createControlService } from "./service.ts";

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
    const second = await openSocket("client-2");

    // Second connection superseded first; first's toggle must fail without invoking setAnalysisMode.
    const staleResult = await first.sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-stale",
      active: true,
    });
    expect(staleResult.ok).toBe(false);
    expect(staleResult.requestId).toBe("req-stale");
    expect(typeof staleResult.reason).toBe("string");
    expect(calls).toBe(0);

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
    await Bun.sleep(40);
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
    await Bun.sleep(40);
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
    await Bun.sleep(40);

    // Superseded socket tries to overwrite with stale epoch.
    first.socket.send(
      JSON.stringify({
        type: "client.live_video.stats",
        sessionId,
        connectionEpoch: first.epoch,
        activeSource: "camera",
        stats: { ...validStats, bytesSent: 1 },
      }),
    );
    await Bun.sleep(40);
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
    await Bun.sleep(40);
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
    await Bun.sleep(40);
    expect(service.inspectLiveVideo(camSession).outboundWebRtc?.bytesSent).toBe(77_000);

    const base = `http://127.0.0.1:${service.port}/v1`;
    const adminHeaders = {
      Authorization: "Bearer admin-token",
      "Content-Type": "application/json",
    };
    const disableRes = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: false, affect_enabled: false }),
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
});
