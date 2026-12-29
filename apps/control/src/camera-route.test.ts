import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { createFakeVision, DEFAULT_SFACE_MODEL_NAME } from "@overseer/camera-vision";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import { CameraSessions, type CameraNote, type CameraUpload } from "./camera-sessions.ts";
import { Ledger } from "./ledger.ts";
import { SHARED_FACE_FILE } from "./paired-owner-profile.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { createControlService } from "./service.ts";

const LUMA = { width: 16, height: 9 };
const JPEG = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup(options: { camera?: boolean; call?: boolean } = {}) {
  const uploads: CameraUpload[] = [];
  const stopped: string[] = [];
  const disconnected: number[] = [];
  let on = false;
  const service = createControlService({
    port: 0,
    authenticate: (request) => {
      const token = request.headers.get("authorization");
      if (token === "Bearer admin") return { kind: "admin" };
      return token === "Bearer phone" ? { kind: "device", deviceId: "phone-1" } : false;
    },
    ...(options.camera !== false && {
      camera: {
        frame(upload: CameraUpload) {
          if (stopped.includes(upload.cameraId)) return false;
          uploads.push(upload);
          return (on = true);
        },
        isOn: () => on,
        stop: (_: string, cameraId: string) => void stopped.push(cameraId),
        closeConnection: (_: string, epoch: number) => void disconnected.push(epoch),
        closeAll() {},
        searching: (_: string, cameraId: string) => on && cameraId === "0000-camera-a",
      },
      canStartCamera: (_sessionId, owner) => options.call !== false && owner === "desktop",
    }),
  });
  closers.push(() => service.close());

  const connect = async (clientId: string, start: Record<string, unknown>) => {
    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": clientId },
    } as never);
    const ready = Promise.withResolvers<number>();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type: string;
        connectionEpoch?: number;
        message?: string;
      };
      if (message.type === "session" && typeof message.connectionEpoch === "number")
        ready.resolve(message.connectionEpoch);
      if (message.type === "error") ready.reject(new Error(message.message ?? String(data)));
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({ ...start, sessionId: "call-1", provider: "openai", owner: "desktop" }),
    );
    return { socket, epoch: await ready.promise };
  };
  const { socket, epoch } = await connect("desktop-main", { type: "start" });

  const request = (
    method: "POST" | "DELETE",
    headers: Record<string, string> = {},
    body: Uint8Array = new Uint8Array([
      ...new Uint8Array(LUMA.width * LUMA.height).fill(7),
      ...JPEG,
    ]),
  ) =>
    fetch(`http://127.0.0.1:${service.port}/v1/sessions/call-1/camera`, {
      method,
      headers: {
        Authorization: "Bearer admin",
        "x-client-id": "desktop-main",
        "x-connection-epoch": String(epoch),
        "x-camera-id": "0000-camera-a",
        "x-frame-at-ms": "250",
        "x-frame-size": "640x360",
        "x-luma-size": `${LUMA.width}x${LUMA.height}`,
        ...headers,
      },
      ...(method === "POST" && { body: new Uint8Array(body) }),
    });
  const available = async () =>
    (
      await fetch(`http://127.0.0.1:${service.port}/v1/camera`, {
        headers: { Authorization: "Bearer admin" },
      })
    ).json();
  return {
    port: service.port,
    uploads,
    stopped,
    disconnected,
    epoch,
    socket,
    connect,
    request,
    available,
  };
}

describe("camera route", () => {
  test("desktop solo and loss use the active camera fence and reject biometric payloads", async () => {
    const { port, request, epoch } = await setup();
    const post = (body: unknown, connection = epoch) =>
      fetch(`http://127.0.0.1:${port}/v1/sessions/call-1/camera/identity-hint`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "x-camera-id": "0000-camera-a",
          "x-connection-epoch": String(connection),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const match = { kind: "match", faceCount: 1, ownerFaceIndex: 0, atMs: 10 };
    const lost = { kind: "lost", faceCount: 0, atMs: 15 };
    expect((await post(match)).status).toBe(409);
    await request("POST");
    expect((await post(match)).status).toBe(200);
    expect((await post(lost)).status).toBe(200);
    expect((await post(lost, epoch + 1)).status).toBe(403);
    for (const invalid of [
      { ...match, kind: "lost" },
      { ...match, ownerFaceIndex: undefined },
      { ...lost, ownerFaceIndex: 0 },
      { ...match, cropsRgb112: [] },
    ]) {
      expect((await post(invalid)).status).toBe(400);
    }
  });

  test("only the desktop that has the camera on can say that it is searching", async () => {
    const { port, request, epoch } = await setup();
    const post = (headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/v1/sessions/call-1/camera/searching`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "x-camera-id": "0000-camera-a",
          "x-connection-epoch": String(epoch),
          ...headers,
        },
      }).then(({ status }) => status);
    expect(await post()).toBe(409);
    await request("POST");
    expect(await post()).toBe(200);
    expect(await post({ "x-camera-id": "0000-camera-b" })).toBe(403);
    expect(await post({ "x-connection-epoch": String(epoch + 1) })).toBe(403);
    expect(await post({ Authorization: "Bearer phone" })).toBe(403);
  });

  test("splits the grayscale copy from the JPEG and takes the frame", async () => {
    const { request, uploads, epoch, available } = await setup();
    expect(await available()).toEqual({ available: true });
    expect((await request("POST")).status).toBe(204);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      sessionId: "call-1",
      connectionEpoch: epoch,
      cameraId: "0000-camera-a",
      atMs: 250,
      width: 640,
      height: 360,
    });
    expect(uploads[0]!.luma.data).toEqual(new Uint8Array(LUMA.width * LUMA.height).fill(7));
    expect(uploads[0]!.jpeg).toEqual(JPEG);
  });

  test("is off unless the daemon has a camera", async () => {
    const { request, available } = await setup({ camera: false });
    expect(await available()).toEqual({ available: false });
    expect((await request("POST")).status).toBe(404);
  });

  test("takes frames only from this window's current connection", async () => {
    const { request, uploads, epoch } = await setup();
    expect((await request("POST", { "x-connection-epoch": String(epoch + 1) })).status).toBe(403);
    expect((await request("POST", { "x-client-id": "someone-else" })).status).toBe(403);
    expect((await request("POST", { Authorization: "Bearer phone" })).status).toBe(403);
    expect((await request("POST", { Authorization: "Bearer wrong" })).status).toBe(401);
    expect(uploads).toHaveLength(0);
  });

  test("waits for a voice call, without telling the window to give up", async () => {
    const { request, uploads } = await setup({ call: false });
    expect((await request("POST")).status).toBe(503);
    expect(uploads).toHaveLength(0);
  });

  test("refuses a body that is not a frame", async () => {
    const { request, uploads } = await setup();
    expect((await request("POST", {}, new Uint8Array(20))).status).toBe(400);
    expect((await request("POST", { "x-luma-size": "9999x9999" })).status).toBe(400);
    expect((await request("POST", { "x-frame-at-ms": "soon" })).status).toBe(400);
    expect((await request("POST", { "x-camera-id": "" })).status).toBe(400);
    expect((await request("POST", {}, new Uint8Array(3 * 1024 * 1024))).status).toBe(413);
    expect(uploads).toHaveLength(0);
  });

  test("a stopped camera refuses later frames", async () => {
    const { request, stopped } = await setup();
    await request("POST");
    expect((await request("DELETE")).status).toBe(204);
    expect(stopped).toEqual(["0000-camera-a"]);
    expect((await request("POST")).status).toBe(409);
  });

  test("ends when the window disconnects", async () => {
    const { request, disconnected, epoch, socket } = await setup();
    await request("POST");
    socket.close();
    await until(() => disconnected.includes(epoch), "the end of the connection");
    expect(disconnected).toContain(epoch);
  });

  test("ends when another window takes the session over", async () => {
    const { request, disconnected, epoch, connect } = await setup();
    await request("POST");
    const taken = await connect("desktop-other", { type: "resume", afterSequence: 0 });
    expect(taken.epoch).not.toBe(epoch);
    expect(disconnected).toEqual([epoch]);
    expect((await request("POST")).status).toBe(403);
    taken.socket.close();
  });

  test("accepts enrolled mobile device camera uploads with validated x-camera-pose", async () => {
    const { uploads, stopped } = await setup();
    const canStartOwners: Array<"desktop" | "android"> = [];
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer phone"
          ? { kind: "device", deviceId: "s26-1" }
          : false,
      prepareSession: async () => ({ commit() {}, rollback() {} }),
      camera: {
        frame(upload: CameraUpload) {
          uploads.push(upload);
          return true;
        },
        isOn: () => uploads.length > 0,
        stop: (_: string, cameraId: string) => void stopped.push(cameraId),
        closeConnection() {},
        closeAll() {},
      },
      canStartCamera: (_sessionId, owner) => {
        canStartOwners.push(owner);
        return owner === "android";
      },
    });
    closers.push(() => service.close());

    const avail = await (
      await fetch(`http://127.0.0.1:${service.port}/v1/camera`, {
        headers: { Authorization: "Bearer phone" },
      })
    ).json();
    expect(avail).toEqual({ available: true });

    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer phone" },
    } as never);
    const ready = Promise.withResolvers<number>();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type: string;
        connectionEpoch?: number;
        message?: string;
      };
      if (message.type === "session" && typeof message.connectionEpoch === "number")
        ready.resolve(message.connectionEpoch);
      if (message.type === "error") ready.reject(new Error(message.message ?? String(data)));
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({ type: "start", sessionId: "walk-1", provider: "openai", owner: "android" }),
    );
    const epoch = await ready.promise;

    const frameBody = new Uint8Array([
      ...new Uint8Array(LUMA.width * LUMA.height).fill(4),
      ...JPEG,
    ]);
    const poseHeader = JSON.stringify({
      facing: "environment",
      headingDeg: -10,
      pitchDeg: 5,
      rollDeg: -2,
      angularVelDegPerSec: 12,
      location: { latitude: 37.7749, longitude: -122.4194, accuracyM: 1.5, source: "vps" },
    });
    const ok = await fetch(`http://127.0.0.1:${service.port}/v1/sessions/walk-1/camera`, {
      method: "POST",
      headers: {
        Authorization: "Bearer phone",
        "x-connection-epoch": String(epoch),
        "x-camera-id": "s26-cam-001",
        "x-frame-at-ms": "250",
        "x-frame-size": "640x360",
        "x-luma-size": `${LUMA.width}x${LUMA.height}`,
        "x-camera-pose": poseHeader,
      },
      body: frameBody,
    });
    expect(ok.status).toBe(204);
    expect(canStartOwners).toEqual(["android"]);
    expect(uploads.at(-1)?.pose).toMatchObject({
      facing: "environment",
      headingDeg: 350,
      pitchDeg: 5,
      location: { source: "vps", accuracyM: 1.5 },
    });

    const badPose = await fetch(`http://127.0.0.1:${service.port}/v1/sessions/walk-1/camera`, {
      method: "POST",
      headers: {
        Authorization: "Bearer phone",
        "x-connection-epoch": String(epoch),
        "x-camera-id": "s26-cam-001",
        "x-frame-at-ms": "500",
        "x-frame-size": "640x360",
        "x-luma-size": `${LUMA.width}x${LUMA.height}`,
        "x-camera-pose": JSON.stringify({
          location: { latitude: 999, longitude: 0, source: "gps" },
        }),
      },
      body: frameBody,
    });
    expect(badPose.status).toBe(400);

    const stopRes = await fetch(`http://127.0.0.1:${service.port}/v1/sessions/walk-1/camera`, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer phone",
        "x-connection-epoch": String(epoch),
        "x-camera-id": "s26-cam-001",
      },
    });
    expect(stopRes.status).toBe(204);
    expect(stopped).toContain("s26-cam-001");
    socket.close();
  });

  test("runtime canStartCamera accepts active iPad/mobile OpenAI voice calls and activates CameraSessions", async () => {
    const fakeOperator: OperatorContract = {
      target: {
        threadId: "t3-camera-test",
        projectId: "proj-1",
        model: { instanceId: "codex", model: "gpt-6.1-terra", options: [] },
      },
      async dispatch(action) {
        return { kind: "accepted", commandId: action.commandId };
      },
      async reconcile() {
        return undefined;
      },
      async events() {
        return {
          async *[Symbol.asyncIterator]() {},
        };
      },
    };
    const operators: OperatorManagerContract = {
      create: async () => fakeOperator,
      bind: async () => fakeOperator,
      deleteTarget: async (target) => ({ kind: "verified-absent", target }),
      discard: async () => {},
      settleWhenIdle: () => {},
      catalog: async () => ({ providers: [] }),
    };
    const eyes = createFakeVision(() => "SEEN f-000001\nA person smiling at an iPad.");
    const cameraNotes: Array<{ sessionId: string; note: CameraNote }> = [];
    let now = 0;
    const camera = new CameraSessions({
      now: () => now,
      examiner: eyes,
      note: (sessionId, note) => {
        cameraNotes.push({ sessionId, note });
        return true;
      },
    });
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const dir = await mkdtemp(join(tmpdir(), "camera-profile-"));
    closers.push(() => rm(dir, { recursive: true, force: true }));
    const ownerProfilePath = join(dir, SHARED_FACE_FILE);
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators,
      camera,
      pairedOwnerFiles: { directory: dir, modelPaths: [] },
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === "Bearer admin") return { kind: "admin" };
        if (token === "Bearer other") return { kind: "device", deviceId: "other" };
        return token === "Bearer ipad" ? { kind: "device", deviceId: "ipad-skadi" } : false;
      },
      openAiRealtime: {
        createCall: async () => ({
          answerSdp: "v=0\r\n",
          providerSessionId: "live-ipad-1",
        }),
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
        deliverVisualAnswer() {
          return true;
        },
      },
    });
    closers.push(async () => {
      camera.closeAll();
      await runtime.close();
    });

    const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer ipad" },
    } as never);
    const ready = Promise.withResolvers<number>();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type: string;
        connectionEpoch?: number;
        message?: string;
      };
      if (message.type === "session" && typeof message.connectionEpoch === "number")
        ready.resolve(message.connectionEpoch);
      if (message.type === "error") ready.reject(new Error(message.message ?? String(data)));
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    const voiceCallId = crypto.randomUUID();
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "ipad-sess-1",
        provider: "openai",
        owner: "android",
        voiceCallId,
        callDevice: { kind: "ipad", name: "Skadi" },
      }),
    );
    const epoch = await ready.promise;

    const frameBody = new Uint8Array([
      ...new Uint8Array(LUMA.width * LUMA.height).fill(4),
      ...JPEG,
    ]);
    const uploadFrame = (
      atMs: number,
      auth = "Bearer ipad",
      extraHeaders: Record<string, string> = {},
    ) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera`, {
        method: "POST",
        headers: {
          Authorization: auth,
          "x-connection-epoch": String(epoch),
          "x-camera-id": "skadi-cam-01",
          "x-frame-at-ms": String(atMs),
          "x-frame-size": "640x480",
          "x-luma-size": `${LUMA.width}x${LUMA.height}`,
          "x-camera-pose": JSON.stringify({ facing: "user", pitchDeg: 10, rollDeg: 0 }),
          ...extraHeaders,
        },
        body: frameBody,
      });

    const loadProfile = (overrides: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera/owner-profile`, {
        headers: {
          Authorization: "Bearer ipad",
          "x-connection-epoch": String(epoch),
          "x-camera-id": "skadi-cam-01",
          ...overrides,
        },
      });
    expect((await loadProfile()).status).toBe(409);

    // Before the voice call is established, camera frames are rejected with 503.
    expect((await uploadFrame(0)).status).toBe(503);
    expect(camera.isOn("ipad-sess-1")).toBe(false);

    // Establish the mobile OpenAI voice call.
    const startCall = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: {
        Authorization: "Bearer ipad",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "ipad-sess-1",
        connectionEpoch: epoch,
        voiceCallId,
        sdp: "v=0\r\n",
      }),
    });
    expect(startCall.status).toBe(200);

    // Now iPad camera frames must be accepted and mark the camera active.
    const accepted = await uploadFrame(250);
    expect(accepted.status).toBe(204);
    expect(camera.isOn("ipad-sess-1")).toBe(true);
    expect(camera.latestPose("ipad-sess-1")).toMatchObject({ facing: "user", pitchDeg: 10 });

    expect(await (await loadProfile()).json()).toMatchObject({ profile: null, revision: null });
    await writeFile(ownerProfilePath, "invalid", { mode: 0o600 });
    expect(await (await loadProfile()).json()).toMatchObject({ profile: null, revision: null });
    const profile = {
      version: 1,
      model: DEFAULT_SFACE_MODEL_NAME,
      dims: 128,
      vector: [1, ...Array(127).fill(0)],
      enrolledAt: "2026-12-01T00:00:00Z",
    };
    await writeFile(ownerProfilePath, JSON.stringify(profile));
    expect(await (await loadProfile()).json()).toMatchObject({ profile: null, revision: null });
    await writeFile(
      ownerProfilePath,
      JSON.stringify({ ...profile, revision: "rev-1", unexpected: "private" }),
    );
    expect((await loadProfile({ Authorization: "Bearer other" })).status).toBe(403);
    expect(
      (await loadProfile({ Authorization: "Bearer admin", "x-client-id": "desktop-1" })).status,
    ).toBe(403);
    expect((await loadProfile({ "x-connection-epoch": String(epoch + 1) })).status).toBe(403);
    expect((await loadProfile({ "x-camera-id": "stale-camera" })).status).toBe(409);
    const loaded = await loadProfile();
    expect(loaded.headers.get("cache-control")).toContain("no-store");
    expect(await loaded.json()).toEqual({ enrolled: true, profile, revision: "rev-1" });

    const postSolo = (revision?: string) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera/identity-hint`, {
        method: "POST",
        headers: {
          Authorization: "Bearer ipad",
          ...(revision ? { "x-owner-revision": revision } : {}),
          "Content-Type": "application/json",
          "x-connection-epoch": String(epoch),
          "x-camera-id": "skadi-cam-01",
        },
        body: JSON.stringify({ faceCount: 1, ownerFaceIndex: 0, atMs: 260 }),
      });
    expect((await postSolo()).status).toBe(403);
    expect((await postSolo("old-revision")).status).toBe(403);
    const solo = await postSolo("rev-1");
    expect(await solo.json()).toEqual({ delivered: true });
    expect(cameraNotes.at(-1)?.note).toMatchObject({
      kind: "identity",
      text: expect.stringContaining("Bex"),
    });
    now += 2100;

    const hintResp = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera/identity-hint`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer ipad",
          "x-owner-revision": "rev-1",
          "Content-Type": "application/json",
          "x-connection-epoch": String(epoch),
          "x-camera-id": "skadi-cam-01",
        },
        body: JSON.stringify({
          faceCount: 2,
          ownerFaceIndex: 0,
          ownerBox: { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
          atMs: 300,
        }),
      },
    );
    expect(hintResp.status).toBe(200);
    expect(await hintResp.json()).toEqual({ delivered: true });
    expect(cameraNotes.at(-1)?.note).toMatchObject({
      kind: "identity",
      text: expect.stringMatching(/if asked.*later frames/i),
    });

    await writeFile(ownerProfilePath, JSON.stringify(profile));
    expect((await postSolo("rev-1")).status).toBe(403);
    expect(await (await loadProfile()).json()).toMatchObject({ profile: null, revision: null });

    const invalidPayloads: unknown[] = [
      { faceCount: 0, atMs: 350 },
      { faceCount: 1, atMs: 350 },
      { faceCount: 1, ownerFaceIndex: 1, atMs: 350 },
      { faceCount: 1, ownerFaceIndex: 0, cropsRgb112: ["private"], atMs: 350 },
      { faceCount: 2, ownerFaceIndex: 2, atMs: 350 },
      {
        faceCount: 2,
        ownerBox: { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
        atMs: 350,
      },
      {
        faceCount: 2,
        ownerFaceIndex: 0,
        ownerBox: { xMin: -0.2, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
        atMs: 350,
      },
      {
        faceCount: 2,
        ownerFaceIndex: 0,
        ownerBox: { xMin: 0.7, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
        atMs: 350,
      },
      {
        faceCount: 2,
        ownerFaceIndex: 0,
        ownerBox: { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.6, extra: 1 },
        atMs: 350,
      },
      { faceCount: 2, atMs: 1e20 },
      { faceCount: 2, atMs: 350, unexpected: true },
    ];
    for (const body of invalidPayloads) {
      const resp = await fetch(
        `http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera/identity-hint`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer ipad",
            "Content-Type": "application/json",
            "x-connection-epoch": String(epoch),
            "x-camera-id": "skadi-cam-01",
          },
          body: JSON.stringify(body),
        },
      );
      expect(resp.status).toBe(400);
    }

    // Stale x-camera-id on an active session is rejected with 409 conflict.
    const staleCameraHintResp = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera/identity-hint`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer ipad",
          "Content-Type": "application/json",
          "x-connection-epoch": String(epoch),
          "x-camera-id": "skadi-cam-stale",
        },
        body: JSON.stringify({
          faceCount: 2,
          ownerFaceIndex: 0,
          ownerBox: { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
          atMs: 360,
        }),
      },
    );
    expect(staleCameraHintResp.status).toBe(409);

    // A desktop caller cannot hijack the mobile camera session.
    const desktopHijack = await uploadFrame(500, "Bearer admin", { "x-client-id": "desktop-1" });
    expect(desktopHijack.status).toBe(403);

    const located = {
      "x-camera-pose": JSON.stringify({
        facing: "user",
        pitchDeg: 8,
        location: { latitude: 40, longitude: -3, source: "gps" },
      }),
    };
    expect((await uploadFrame(510, "Bearer ipad", located)).status).toBe(204);
    expect(camera.latestPose("ipad-sess-1")?.location).toBeDefined();
    const revoke = () =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/sessions/ipad-sess-1/camera`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer ipad",
          "x-connection-epoch": String(epoch),
          "x-camera-id": "skadi-cam-01",
          "x-location-generation": "1",
        },
      });
    expect((await revoke()).status).toBe(204);
    expect(camera.latestPose("ipad-sess-1")?.location).toBeUndefined();
    expect(camera.latestFrame("ipad-sess-1")?.pose?.location).toBeUndefined();
    expect((await uploadFrame(520, "Bearer ipad", located)).status).toBe(204);
    expect(camera.latestPose("ipad-sess-1")).toEqual({ facing: "user", pitchDeg: 8 });
    expect(
      (await uploadFrame(530, "Bearer ipad", { ...located, "x-location-generation": "1" })).status,
    ).toBe(204);
    expect((await revoke()).status).toBe(204);
    expect(camera.latestPose("ipad-sess-1")?.location).toBeDefined();

    // Ending the mobile voice call closes the camera and returns 503 for subsequent starts.
    const endCall = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer ipad",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "ipad-sess-1",
        connectionEpoch: epoch,
        voiceCallId,
      }),
    });
    expect(endCall.status).toBe(200);
    expect(camera.isOn("ipad-sess-1")).toBe(false);
    expect((await uploadFrame(750)).status).toBe(503);
    expect((await loadProfile()).status).toBe(409);

    // Desktop OpenAI voice calls continue to start the camera normally.
    const desktopSocket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "desktop-cam-1" },
    } as never);
    const desktopReady = Promise.withResolvers<number>();
    desktopSocket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type: string;
        connectionEpoch?: number;
        message?: string;
      };
      if (message.type === "session" && typeof message.connectionEpoch === "number")
        desktopReady.resolve(message.connectionEpoch);
      if (message.type === "error") desktopReady.reject(new Error(message.message ?? String(data)));
    });
    await new Promise((resolve) => desktopSocket.addEventListener("open", resolve, { once: true }));
    desktopSocket.send(
      JSON.stringify({
        type: "start",
        sessionId: "desk-sess-1",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const desktopEpoch = await desktopReady.promise;
    const startDesktopCall = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: {
        Authorization: "Bearer admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "desk-sess-1",
        connectionEpoch: desktopEpoch,
        sdp: "v=0\r\n",
      }),
    });
    expect(startDesktopCall.status).toBe(200);
    const desktopUpload = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/desk-sess-1/camera`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-cam-1",
          "x-connection-epoch": String(desktopEpoch),
          "x-camera-id": "desk-cam-01",
          "x-frame-at-ms": "250",
          "x-frame-size": "640x360",
          "x-luma-size": `${LUMA.width}x${LUMA.height}`,
        },
        body: frameBody,
      },
    );
    expect(desktopUpload.status).toBe(204);
    expect(camera.isOn("desk-sess-1")).toBe(true);

    desktopSocket.close();
    socket.close();
  });
});
