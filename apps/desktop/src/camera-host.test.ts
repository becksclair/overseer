import { describe, expect, test } from "bun:test";
import {
  createCameraHost,
  type CameraConnection,
  type CameraHostPorts,
  type CameraHostStopReason,
} from "./camera-host.ts";

const ID = "6f1d3c2e-0f35-4a55-9a43-0f2f1f3b1a10";
const OTHER_ID = "0b0a4a7a-62c6-4f8e-a3a1-0a4a8f8c2d11";
const CONNECTION: CameraConnection = { sessionId: "s 1", connectionEpoch: 3, clientId: "client-1" };

function frameFor(cameraId = ID, atMs = 250) {
  return {
    cameraId,
    atMs,
    width: 640,
    height: 360,
    lumaWidth: 2,
    lumaHeight: 2,
    luma: Uint8Array.of(1, 2, 3, 4),
    jpeg: Uint8Array.of(0xff, 0xd8, 0xff, 0xe0),
  };
}

function fixture(probe?: () => Promise<string | undefined>) {
  const log: string[] = [];
  const posts: Array<{
    endpoint: string;
    headers: Record<string, string>;
    body: Uint8Array;
    timeoutMs?: number;
  }> = [];
  const stopped: Array<[string, CameraHostStopReason]> = [];
  const state = {
    connection: { ...CONNECTION } as CameraConnection | undefined,
    reply: { ok: true, status: 204 } as { ok: boolean; status?: number },
    holdPosts: false,
    canShow: true,
    release: [] as Array<() => void>,
  };
  const ports: CameraHostPorts = {
    connection: () => state.connection,
    post: (request) => {
      posts.push({
        endpoint: request.endpoint,
        headers: request.headers,
        body: request.body,
        timeoutMs: request.timeoutMs,
      });
      log.push("post");
      if (!state.holdPosts) return Promise.resolve(state.reply);
      return new Promise((resolve, reject) => {
        state.release.push(() => resolve(state.reply));
        request.signal.addEventListener("abort", () => {
          log.push("post aborted");
          reject(new Error("aborted"));
        });
      });
    },
    remove: async (request) => {
      log.push(`delete ${request.endpoint} ${request.headers["X-Camera-Id"]}`);
    },
    canShowCamera: () => state.canShow,
    onActive: (active) => log.push(`active ${active}`),
    onStopped: (cameraId, reason) => {
      stopped.push([cameraId, reason]);
      log.push(`stopped ${reason}`);
    },
  };
  const host = createCameraHost(ports, probe);
  return { host, log, posts, stopped, state, ports };
}

describe("camera host", () => {
  test("Auto only probes in a visible call and discards a late probe after a stop", async () => {
    let calls = 0;
    const { host, state } = fixture(async () => {
      calls++;
      return "active";
    });
    state.canShow = false;
    await expect(host.prepareShared(ID)).rejects.toThrow();
    state.canShow = true;
    await expect(host.prepareShared("bad")).rejects.toThrow();
    expect(calls).toBe(0);
    const pending = host.prepareShared(ID);
    await host.stop("system");
    await expect(pending).rejects.toThrow();
    expect(calls).toBe(1);
    expect(host.active()).toBe(false);
  });

  test("a shared hint is fenced by the live share, indicator and connection and carries only coarse fields", async () => {
    const { ports, state, posts } = fixture();
    let share: string | undefined = "active";
    const host = createCameraHost(
      ports,
      async () => share,
      () => ({
        activeShare: () => share,
        read: async () => "skip" as const,
        close: () => {
          share = undefined;
        },
      }),
    );
    expect(await host.prepareShared(ID)).toBe(true);
    host.begin({ cameraId: ID, ...CONNECTION, shared: true });
    const hint = { kind: "match", faceCount: 1, ownerFaceIndex: 0, atMs: 10 };
    const post = () => host.identityHint({ cameraId: ID, hint: { ...hint, extra: "private" } });
    expect(await post()).toEqual({ accepted: true });
    expect(JSON.parse(new TextDecoder().decode(posts[0]!.body))).toEqual(hint);
    state.canShow = false;
    expect((await post()).accepted).toBeFalse();
    state.canShow = true;
    state.connection = undefined;
    expect((await post()).accepted).toBeFalse();
    state.connection = CONNECTION;
    share = undefined;
    expect((await post()).accepted).toBeFalse();
    expect(posts).toHaveLength(1);
    await host.end(ID);
  });

  test("Auto cannot read before begin or send identity hints before a shared frame arrives", async () => {
    const { host, posts } = fixture(async () => "active");
    expect(await host.prepareShared(ID)).toBe(true);
    expect(await host.sharedView(ID)).toBe("ended");
    expect(host.begin({ cameraId: ID, ...CONNECTION, shared: true })).toEqual({ ok: true });
    expect(await host.identityHint({ cameraId: ID, hint: { faceCount: 2 } })).toEqual({
      accepted: false,
    });
    expect(posts).toHaveLength(0);
  });

  test("only the chosen shared camera in a visible, current call may request a view", async () => {
    const { host, state } = fixture();
    const input = { cameraId: ID, sessionId: "s 1", connectionEpoch: 3 };
    expect(await host.sharedView(ID)).toBe("ended");
    expect(host.begin(input)).toEqual({ ok: true });
    expect(await host.sharedView(ID)).toBe("ended");
    expect(host.begin({ ...input, shared: true })).toEqual({ ok: true });
    expect(await host.sharedView(OTHER_ID)).toBe("ended");
    state.canShow = false;
    expect(await host.sharedView(ID)).toBe("ended");
    state.canShow = true;
    state.connection = undefined;
    expect(await host.sharedView(ID)).toBe("ended");
  });

  test("begins only for the connection that is open", () => {
    const { host, state } = fixture();
    expect(host.begin({ cameraId: ID, sessionId: "other", connectionEpoch: 3 }).ok).toBe(false);
    expect(host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 4 }).ok).toBe(false);
    expect(host.begin({ cameraId: "nope", sessionId: "s 1", connectionEpoch: 3 }).ok).toBe(false);
    expect(host.begin(null).ok).toBe(false);
    state.connection = undefined;
    expect(host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 }).ok).toBe(false);
    expect(host.active()).toBe(false);
  });

  test("does not begin when nothing could show that it is on", () => {
    const { host, log, state } = fixture();
    state.canShow = false;
    const begun = host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    expect(begun).toMatchObject({ ok: false });
    expect(host.active()).toBe(false);
    expect(log).toEqual([]);
  });

  test("posts a frame with the contract's headers and the luma then JPEG body", async () => {
    const { host, posts, log } = fixture();
    expect(host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 })).toEqual({
      ok: true,
    });
    expect(await host.frame(frameFor())).toBe("accepted");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.endpoint).toBe("/v1/sessions/s%201/camera");
    expect(posts[0]!.headers).toEqual({
      "X-Client-Id": "client-1",
      "X-Connection-Epoch": "3",
      "X-Camera-Id": ID,
      "Content-Type": "application/octet-stream",
      "X-Frame-At-Ms": "250",
      "X-Frame-Size": "640x360",
      "X-Luma-Size": "2x2",
    });
    expect([...posts[0]!.body]).toEqual([1, 2, 3, 4, 0xff, 0xd8, 0xff, 0xe0]);
    expect(log).toEqual(["active true", "post"]);
  });

  test("a 4xx is refused, a 5xx or no answer is failed, and neither ends the session", async () => {
    const { host, state } = fixture();
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    state.reply = { ok: false, status: 409 };
    expect(await host.frame(frameFor())).toBe("refused");
    state.reply = { ok: false, status: 503 };
    expect(await host.frame(frameFor())).toBe("failed");
    state.reply = { ok: false };
    expect(await host.frame(frameFor())).toBe("failed");
    expect(host.active()).toBe(true);
  });

  test("refuses a frame that is malformed, for another camera, or before begin", async () => {
    const { host, posts } = fixture();
    expect(await host.frame(frameFor())).toBe("ended");
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    expect(await host.frame(frameFor(OTHER_ID))).toBe("ended");
    expect(await host.frame({ ...frameFor(), luma: new Uint8Array(3) })).toBe("ended");
    expect(posts).toHaveLength(0);
  });

  test("sends exactly one DELETE however many times the session is ended", async () => {
    const { host, log } = fixture();
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    await Promise.all([host.end(ID), host.end(ID), host.stop("system"), host.stop("user")]);
    await host.end(ID);
    expect(log.filter((line) => line.startsWith("delete"))).toEqual([
      `delete /v1/sessions/s%201/camera ${ID}`,
    ]);
    expect(host.active()).toBe(false);
  });

  test("ending for another camera id changes nothing", async () => {
    const { host, log } = fixture();
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    await host.end(OTHER_ID);
    await host.end(undefined);
    expect(host.active()).toBe(true);
    expect(log.some((line) => line.startsWith("delete"))).toBe(false);
  });

  test("a frame still on its way is aborted and settles before the DELETE goes out", async () => {
    const { host, log, state } = fixture();
    state.holdPosts = true;
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    const pending = host.frame(frameFor());
    await Promise.resolve();
    await host.end(ID);
    expect(await pending).toBe("ended");
    expect(log.slice(-3)).toEqual([
      "active false",
      "post aborted",
      `delete /v1/sessions/s%201/camera ${ID}`,
    ]);
  });

  test("a frame sent while one is on its way is not posted", async () => {
    const { host, posts, state } = fixture();
    state.holdPosts = true;
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    const first = host.frame(frameFor());
    expect(await host.frame(frameFor(ID, 500))).toBe("failed");
    expect(posts).toHaveLength(1);
    state.release[0]!();
    expect(await first).toBe("accepted");
  });

  test("stop tells the page before the DELETE", async () => {
    const { host, log, stopped } = fixture();
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    await host.stop("system");
    expect(stopped).toEqual([[ID, "system"]]);
    expect(log).toEqual([
      "active true",
      "stopped system",
      "active false",
      `delete /v1/sessions/s%201/camera ${ID}`,
    ]);
  });

  test("a changed connection ends the session on the next frame and on reconcile", async () => {
    const first = fixture();
    first.host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    first.state.connection = { ...CONNECTION, connectionEpoch: 4 };
    expect(await first.host.frame(frameFor())).toBe("ended");
    expect(first.stopped).toEqual([[ID, "connection-changed"]]);
    expect(first.posts).toHaveLength(0);

    const second = fixture();
    second.host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    await second.host.reconcile();
    expect(second.host.active()).toBe(true);
    second.state.connection = undefined;
    await second.host.reconcile();
    expect(second.host.active()).toBe(false);
    expect(second.log.filter((line) => line.startsWith("delete"))).toHaveLength(1);
  });

  test("beginning again closes the earlier session first, with its own DELETE", async () => {
    const { host, log } = fixture();
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    host.begin({ cameraId: OTHER_ID, sessionId: "s 1", connectionEpoch: 3 });
    await host.end(OTHER_ID);
    expect(log.filter((line) => line.startsWith("delete"))).toEqual([
      `delete /v1/sessions/s%201/camera ${ID}`,
      `delete /v1/sessions/s%201/camera ${OTHER_ID}`,
    ]);
    expect(log.filter((line) => line.startsWith("active"))).toEqual([
      "active true",
      "active false",
    ]);
  });

  test("a DELETE that fails still ends the session", async () => {
    const { host } = fixture();
    const failing = createCameraHost({
      connection: () => CONNECTION,
      post: async () => ({ ok: true }),
      remove: async () => {
        throw new Error("offline");
      },
      canShowCamera: () => true,
      onActive: () => {},
      onStopped: () => {},
    });
    failing.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });
    await failing.end(ID);
    expect(failing.active()).toBe(false);
    expect(host.active()).toBe(false);
  });

  test("identityHint posts to /camera/identity-hint and aborts cleanly on stop", async () => {
    const { host, posts, log, state } = fixture();
    state.holdPosts = true;
    host.begin({ cameraId: ID, sessionId: "s 1", connectionEpoch: 3 });

    const pending = host.identityHint({
      cameraId: ID,
      hint: { faceCount: 2, ownerFaceIndex: 0, atMs: 1_000 },
    });
    await Promise.resolve();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.endpoint).toBe("/v1/sessions/s%201/camera/identity-hint");
    expect(posts[0]!.timeoutMs).toBe(3_000);

    await host.stop("user");
    expect(await pending).toEqual({ accepted: false });
    expect(log).toContain("post aborted");
  });
});

function shared() {
  const f = fixture();
  const calls: unknown[][] = [];
  const searching = { now: false, heldUntil: 0 };
  const view = { jpeg: new Uint8Array(3), moveId: 1, capturedAtMs: 100 };
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      return Promise.resolve();
    };
  const host = createCameraHost(
    f.ports,
    undefined,
    () => ({ read: async () => view, close: () => {}, activeShare: () => "share" }),
    {
      open: ({ cameraId, callId }) => void calls.push(["open", cameraId, callId]),
      see: record("see"),
      look: record("look"),
      searching: () => searching.now,
      held: (capturedAtMs) => searching.now || capturedAtMs <= searching.heldUntil,
      forget: record("forget"),
      enrolled: () => {},
      set: record("set"),
      enable: record("enable"),
      close: record("close"),
    },
  );
  const begin = (isShared = true) =>
    host.begin({
      cameraId: ID,
      callId: "call",
      shared: isShared,
      sessionId: "s 1",
      connectionEpoch: 3,
    });
  return { ...f, host, calls, begin, searching };
}

describe("following on a shared camera", () => {
  const sighting = {
    box: { xMin: 0.4, yMin: 0.3, xMax: 0.6, yMax: 0.6 },
    capturedAtMs: 10,
    verifiedAtMs: 9,
  };

  test("only the current shared camera takes checked face positions", async () => {
    const { host, calls, begin, state } = shared();
    host.followSighting({ cameraId: ID, sighting });
    begin();
    host.followSighting({ cameraId: ID, sighting: { ...sighting, name: "x" } });
    const leaving = { ...sighting, box: { ...sighting.box, xMax: 1.2 } };
    host.followSighting({ cameraId: ID, sighting: leaving });
    host.followSighting({ cameraId: ID, sighting: null });
    host.followSighting({ cameraId: ID, sighting: null, inSight: true });
    for (const bad of [
      { cameraId: OTHER_ID, sighting },
      { cameraId: ID },
      { cameraId: ID, sighting: { ...sighting, box: { ...sighting.box, xMax: 2.2 } } },
      { cameraId: ID, sighting: { ...sighting, box: { ...sighting.box, yMin: Number.NaN } } },
      { cameraId: ID, sighting: { ...sighting, capturedAtMs: "10" } },
      null,
    ])
      host.followSighting(bad);
    state.connection = { ...CONNECTION, connectionEpoch: 4 };
    host.followSighting({ cameraId: ID, sighting });
    expect(calls).toEqual([
      ["open", ID, "call"],
      ["see", ID, sighting],
      ["see", ID, leaving],
      ["see", ID, null, false],
      ["see", ID, null, true],
    ]);
  });

  test("a search hears about checked pictures and keeps the session open without one", async () => {
    const { host, calls, begin, searching, posts, state } = shared();
    begin();
    host.followLook({ cameraId: ID, capturedAtMs: 10, faces: 0 });
    const cut = { xMin: 0.4, xMax: 0.5, yMin: 0, yMax: 0.13 };
    host.followLook({ cameraId: ID, capturedAtMs: 10, faces: 1, cut });
    host.followLook({ cameraId: ID, capturedAtMs: 10, faces: 1, cut: { ...cut, yMax: 9 } });
    for (const bad of [
      { cameraId: OTHER_ID, capturedAtMs: 10, faces: 0 },
      { cameraId: ID, capturedAtMs: "10", faces: 0 },
      { cameraId: ID, capturedAtMs: 10, faces: 0.5 },
      null,
    ])
      host.followLook(bad);
    expect(calls.slice(1)).toEqual([
      ["look", ID, { capturedAtMs: 10, faces: 0 }],
      ["look", ID, { capturedAtMs: 10, faces: 1, cut }],
      ["look", ID, { capturedAtMs: 10, faces: 1 }],
    ]);

    expect(host.searching()).toBeUndefined();
    searching.now = true;
    expect(await host.searching()).toBe(true);
    expect(posts.map(({ endpoint, body }) => [endpoint, body.length])).toEqual([
      ["/v1/sessions/s%201/camera/searching", 0],
    ]);
    state.connection = { ...CONNECTION, connectionEpoch: 4 };
    host.followLook({ cameraId: ID, capturedAtMs: 20, faces: 0 });
    expect(calls).toHaveLength(4);
  });

  test("a picture on its way arrives before the search is reported", async () => {
    const { host, begin, searching, posts, state } = shared();
    begin();
    state.holdPosts = true;
    const picture = host.frame(frameFor());
    searching.now = true;
    const told = host.searching();
    await Bun.sleep(0);
    expect(posts).toHaveLength(1);
    state.holdPosts = false;
    state.release[0]!();
    expect([await picture, await told]).toEqual(["accepted", true]);
    expect(posts[1]!.endpoint).toEndWith("/camera/searching");
  });

  test("nothing from a search gets out, not even afterwards", async () => {
    const { host, begin, searching, posts } = shared();
    const hint = { cameraId: ID, hint: { faceCount: 1, ownerFaceIndex: 0, atMs: 1_000 } };
    begin();
    searching.now = true;
    // The camera has to stay on, so this is no failure.
    expect(await host.frame(frameFor())).toBe("accepted");
    expect(await host.identityHint(hint)).toEqual({ accepted: false });
    searching.now = false;
    searching.heldUntil = Date.now();
    expect(await host.identityHint(hint)).toEqual({ accepted: false });
    expect(posts).toEqual([]);

    searching.heldUntil = 100;
    expect(await host.sharedView(ID)).toMatchObject({ capturedAtMs: 100, held: true });
    searching.heldUntil = 99;
    expect(await host.sharedView(ID)).not.toHaveProperty("held");
    expect(await host.frame(frameFor())).toBe("accepted");
    expect(await host.identityHint(hint)).toEqual({ accepted: true });
    expect(posts).toHaveLength(2);
  });

  test("an ordinary webcam is never followed", () => {
    const { host, calls, begin } = shared();
    begin(false);
    host.followLook({ cameraId: ID, capturedAtMs: 10, faces: 0 });
    host.followSighting({ cameraId: ID, sighting });
    expect(calls).toEqual([]);
  });

  test("the reason for the end decides who gets the camera back", async () => {
    for (const [stop, end] of [
      [(host: ReturnType<typeof shared>["host"]) => host.end(ID, "call-ended"), "call-ended"],
      [(host: ReturnType<typeof shared>["host"]) => host.end(ID, "user"), "user"],
      [(host: ReturnType<typeof shared>["host"]) => host.end(ID, "standby"), "interrupted"],
      [(host: ReturnType<typeof shared>["host"]) => host.end(ID), "interrupted"],
      [(host: ReturnType<typeof shared>["host"]) => host.stop("user"), "user"],
      [(host: ReturnType<typeof shared>["host"]) => host.stop("system"), "interrupted"],
    ] as const) {
      const { host, calls, begin } = shared();
      begin();
      await stop(host);
      expect(calls.at(-1)).toEqual(["close", ID, end]);
    }
  });
});
