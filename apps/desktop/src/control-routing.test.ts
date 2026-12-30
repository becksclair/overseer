import { describe, expect, test } from "bun:test";
import {
  BoundedResponseTooLargeError,
  controlHttpBaseUrl,
  desktopServiceOnline,
  readBoundedResponseText,
  DEFAULT_CONTROL_URL,
  resolveDesktopControlRoute,
} from "./control-routing";

describe("desktop control routing", () => {
  test("talks to the loopback daemon, packaged or not", () => {
    expect(resolveDesktopControlRoute({}, () => undefined)).toEqual({ url: DEFAULT_CONTROL_URL });
    expect(
      resolveDesktopControlRoute(
        { OVERSEER_CONTROL_URL: "ws://localhost:18787/v1/control" },
        () => undefined,
      ).url,
    ).toBe("ws://localhost:18787/v1/control");
    expect(
      resolveDesktopControlRoute(
        { OVERSEER_CONTROL_URL: "ws://[::1]:18787/v1/control" },
        () => undefined,
      ).url,
    ).toBe("ws://[::1]:18787/v1/control");
    expect(() =>
      resolveDesktopControlRoute(
        { OVERSEER_CONTROL_URL: "wss://overseer.example.com/v1/control" },
        () => undefined,
      ),
    ).toThrow("must be a loopback ws URL");
  });

  test("takes the token from the environment, else the daemon's token file", () => {
    expect(
      resolveDesktopControlRoute({ OVERSEER_CONTROL_TOKEN: "from-env" }, () => "from-file").token,
    ).toBe("from-env");
    expect(resolveDesktopControlRoute({}, () => "from-file").token).toBe("from-file");
    expect(
      resolveDesktopControlRoute(
        { OVERSEER_CONTROL_URL: "ws://127.0.0.1:18787/v1/control" },
        (port) => `from-file-${port}`,
      ).token,
    ).toBe("from-file-18787");
    // overseerd treats an empty OVERSEER_CONTROL_TOKEN as unset and uses the file; so must we.
    expect(
      resolveDesktopControlRoute({ OVERSEER_CONTROL_TOKEN: "" }, () => "from-file").token,
    ).toBe("from-file");
  });

  test("derives the daemon's HTTP origin from the control route", () => {
    expect(controlHttpBaseUrl({ url: DEFAULT_CONTROL_URL }).toString()).toBe(
      "http://127.0.0.1:8787/",
    );
  });

  test("cancels a declared oversized response before reading its body", async () => {
    let bodyReads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        bodyReads += 1;
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, {
      headers: { "content-length": "11" },
    });

    await expect(readBoundedResponseText(response, 10)).rejects.toBeInstanceOf(
      BoundedResponseTooLargeError,
    );
    expect(bodyReads).toBe(0);
    expect(cancelled).toBeTrue();
  });

  test.each([
    ["chunked", undefined],
    ["misleading", "3"],
  ])("cancels observed oversized %s response", async (_label, contentLength) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, {
      headers: contentLength === undefined ? undefined : { "content-length": contentLength },
    });

    await expect(readBoundedResponseText(response, 3)).rejects.toBeInstanceOf(
      BoundedResponseTooLargeError,
    );
    expect(cancelled).toBeTrue();
    expect(response.body?.locked).toBeFalse();
  });

  test("counts missing content length bytes and decodes exact valid UTF-8 JSON", async () => {
    const value = JSON.stringify({ answerSdp: "v=0-✓" });
    const bytes = new TextEncoder().encode(value);
    const utf8PrefixLength = new TextEncoder().encode(
      value.slice(0, value.indexOf("✓")),
    ).byteLength;
    const chunks = [bytes.slice(0, utf8PrefixLength + 1), bytes.slice(utf8PrefixLength + 1)];
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    );

    await expect(readBoundedResponseText(response, bytes.byteLength)).resolves.toBe(value);
    expect(response.body?.locked).toBeFalse();
  });
});

test("one request per desktop health check, with a token check on older daemons", async () => {
  const paths: string[] = [];
  let body: unknown = { ok: true, authenticated: true };
  let valid = true;
  const check = () =>
    desktopServiceOnline(async (path) => {
      paths.push(path);
      if (path === "/v1/settings/defaults") return { available: valid };
      return { available: body !== undefined, body };
    });
  for (let i = 0; i < 15; i++) expect(await check()).toBe(true);
  expect(paths).toEqual(Array(15).fill("/health?authenticated=1"));
  body = { ok: true };
  expect(await check()).toBe(true);
  valid = false;
  expect(await check()).toBe(false);
  expect(paths.slice(-2)).toEqual(["/health?authenticated=1", "/v1/settings/defaults"]);
  for (body of [undefined, null, {}, { ok: false }, { ok: true, authenticated: false }])
    expect(await check()).toBe(false);
  expect(paths).toHaveLength(24);
});
