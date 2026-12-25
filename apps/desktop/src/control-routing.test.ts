import { describe, expect, test } from "bun:test";
import {
  BoundedResponseTooLargeError,
  controlHttpBaseUrl,
  overseerId,
  readBoundedResponseText,
  DEFAULT_CONTROL_URL,
  resolveDesktopControlRoute,
} from "./control-routing";

describe("desktop control routing", () => {
  test("each Overseer has an ID of its own, which does not give its token away", () => {
    const here = { url: DEFAULT_CONTROL_URL, token: "one" };
    const others = [
      { ...here, url: "ws://127.0.0.1:18787/v1/control" },
      { ...here, token: "two" },
      { url: here.url },
    ];
    expect(overseerId({ ...here })).toBe(overseerId(here));
    expect(new Set([here, ...others].map(overseerId)).size).toBe(4);
    expect(overseerId(here)).toMatch(/^[0-9a-f]{32}$/u);
  });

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
