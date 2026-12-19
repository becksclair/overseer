import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm, unlink, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createControlService } from "./service.ts";

test("only a paired device in a live owner camera call gets the opted-in profile and model", async () => {
  const desktopDirectory = await mkdtemp(join(tmpdir(), "overseer-profile-"));
  const path = join(desktopDirectory, "camera-owner-embedding.json");
  const model = join(desktopDirectory, "sface.onnx");
  const profile = {
    version: 1,
    model: "face_recognition_sface_2021dec.onnx",
    dims: 128,
    vector: [1, ...Array(127).fill(0)],
    enrolledAt: new Date().toISOString(),
  };
  const enroll = (pairedRevision?: string) =>
    writeFile(path, JSON.stringify({ ...profile, pairedRevision }), { mode: 0o600 });
  let cameraOn = false,
    owner = true,
    revoked = false,
    voice = true;
  let standalone = false;
  let beforeReauth: (() => Promise<void>) | undefined;
  let delivered = 0;
  const service = createControlService({
    port: 0,
    get pairedOwnerFiles() {
      return standalone ? undefined : { desktopDirectory, modelPaths: [model] };
    },
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin") return { kind: "admin", ownedDesktop: true };
      if (auth === "Bearer phone" && !revoked) {
        const device = { kind: "device", deviceId: "phone" } as const;
        if (beforeReauth && request.bodyUsed) return beforeReauth().then(() => device);
        return device;
      }
      if (auth === "Bearer other") return { kind: "device", deviceId: "other" };
      return false;
    },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    sessionTrustTier: () => (owner ? "owner" : "external_phone"),
    canStartCamera: () => voice,
    camera: {
      isOn: () => cameraOn,
      isActiveCamera: (sessionId, cameraId, epoch) =>
        cameraOn && sessionId === "mobile-owner" && cameraId === "mobile-camera" && epoch === 1,
      frame: () => true,
      noteIdentityHint: () => {
        delivered++;
        return true;
      },
      stop() {},
      closeConnection() {},
      closeAll() {},
    },
  });
  const get = (resource = "profile", token = "phone", etag?: string) =>
    fetch(
      `http://127.0.0.1:${service.port}/v1/${resource.endsWith("changed") ? "" : "sessions/mobile-owner/"}camera/owner-${resource}`,
      {
        method: resource.endsWith("changed") ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "x-connection-epoch": "1",
          "x-camera-id": "mobile-camera",
          ...(etag ? { "If-None-Match": etag } : {}),
        },
      },
    );
  let socket: WebSocket | undefined;
  try {
    await enroll();
    expect((await get("profile", "unknown")).status).toBe(401);
    expect((await get()).status).toBe(403);
    socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer phone" },
    } as never);
    const ready = Promise.withResolvers<void>(),
      changed = Promise.withResolvers<unknown>();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.type === "session") ready.resolve();
      if (message.type === "error") ready.reject(new Error(message.message));
      if (message.type === "camera.owner_profile.changed") changed.resolve(message);
    });
    await new Promise((resolve) => socket!.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "mobile-owner",
        provider: "openai",
        owner: "android",
      }),
    );
    await ready.promise;
    expect((await get()).status).toBe(409);
    cameraOn = true;
    const unscoped = await fetch(`http://127.0.0.1:${service.port}/v1/camera/owner-profile`, {
      headers: { Authorization: "Bearer phone" },
    });
    expect(unscoped.status).toBe(404);
    const empty = { enrolled: false, profile: null, revision: null };
    expect(await (await get()).json()).toEqual(empty);
    expect((await get("model")).status).toBe(403);
    await enroll("rev-1");
    const result = await get();
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({ enrolled: true, profile, revision: "rev-1" });
    expect((await get("model")).status).toBe(404);
    await writeFile(model, "model bytes");
    const bytes = await get("model");
    expect(bytes.headers.get("X-Overseer-Model-Name")).toBe(profile.model);
    expect(await bytes.text()).toBe("model bytes");
    const etag = bytes.headers.get("ETag")!;
    expect((await get("model", "phone", etag)).status).toBe(304);
    expect((await get("profile", "other")).status).toBe(403);
    expect((await get("profile/changed")).status).toBe(403);
    owner = false;
    expect((await get()).status).toBe(403);
    owner = true;
    voice = false;
    expect((await get("model", "phone", etag)).status).toBe(403);
    voice = true;
    await chmod(path, 0o644);
    expect(await (await get()).json()).toEqual(empty);
    await chmod(path, 0o600);
    await enroll("rev-2");
    expect((await get("profile/changed", "admin")).ok).toBeTrue();
    expect(await changed.promise).toEqual({ type: "camera.owner_profile.changed" });
    expect(await (await get()).json()).toMatchObject({ revision: "rev-2" });
    // Revoke between the file read and reauthorization of the matched hint.
    beforeReauth = async () => {
      await enroll();
      expect((await get("profile/changed", "admin")).ok).toBeTrue();
    };
    const hint = (matched: boolean) =>
      fetch(`http://127.0.0.1:${service.port}/v1/sessions/mobile-owner/camera/identity-hint`, {
        method: "POST",
        headers: {
          Authorization: "Bearer phone",
          "x-connection-epoch": "1",
          "x-camera-id": "mobile-camera",
          "x-owner-revision": "rev-2",
        },
        body: JSON.stringify({ faceCount: 2, atMs: 300, ...(matched && { ownerFaceIndex: 0 }) }),
      });
    expect((await hint(true)).status).toBe(403);
    expect(delivered).toBe(0);
    beforeReauth = undefined;
    standalone = true;
    const absent = await get();
    expect(absent.status).toBe(200);
    expect(absent.headers.get("Cache-Control")).toBe("no-store");
    expect(await absent.json()).toEqual(empty);
    expect((await get("profile", "other")).status).toBe(403);
    expect((await hint(true)).status).toBe(403);
    expect(await (await hint(false)).json()).toEqual({ delivered: true });
    expect(delivered).toBe(1);
    standalone = false;
    await unlink(path);
    expect(await (await get()).json()).toEqual(empty);
    expect((await get("model", "phone", etag)).status).toBe(403);
    await enroll("rev-3");
    revoked = true;
    expect((await get()).status).toBe(401);
    revoked = false;
    const disabled = await fetch(`http://127.0.0.1:${service.port}/v1/settings/camera`, {
      method: "PUT",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: false }),
    });
    expect(disabled.ok).toBeTrue();
    expect((await get()).status).toBe(404);
  } finally {
    socket?.close();
    await service.close();
    await rm(desktopDirectory, { recursive: true, force: true });
  }
});
