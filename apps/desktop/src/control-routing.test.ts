import { describe, expect, test } from "bun:test";
import {
  BoundedResponseTooLargeError,
  controlHttpBaseUrl,
  readBoundedResponseText,
  resolveDesktopControlRoute,
  SAGA_INTEGRATION_OPT_IN,
  SAGA_PRODUCTION_CONTROL_URL,
} from "./control-routing";

describe("desktop control routing", () => {
  test("routes packaged production only to the canonical Saga daemon", () => {
    const productionEnvironment = {
      OVERSEER_RUNTIME_ENVIRONMENT: "production",
      OVERSEER_CONTROL_TOKEN: "production-secret",
    };
    expect(resolveDesktopControlRoute(true, productionEnvironment)).toEqual({
      environment: "production",
      url: SAGA_PRODUCTION_CONTROL_URL,
      token: "production-secret",
    });
    expect(() => resolveDesktopControlRoute(true, {})).toThrow(
      "requires OVERSEER_RUNTIME_ENVIRONMENT=production",
    );
    expect(() =>
      resolveDesktopControlRoute(true, { OVERSEER_RUNTIME_ENVIRONMENT: "production" }),
    ).toThrow("requires OVERSEER_CONTROL_TOKEN");
    expect(() =>
      resolveDesktopControlRoute(true, {
        ...productionEnvironment,
        OVERSEER_CONTROL_URL: "ws://127.0.0.1:8787/v1/control",
      }),
    ).toThrow("does not accept OVERSEER_CONTROL_URL overrides");
    expect(() =>
      resolveDesktopControlRoute(false, { OVERSEER_RUNTIME_ENVIRONMENT: "production" }),
    ).toThrow("requires packaged Overseer");
    expect(() =>
      resolveDesktopControlRoute(false, { OVERSEER_RUNTIME_ENVIRONMENT: "development" }),
    ).toThrow("must be production when set");
  });

  test("keeps ordinary development on a loopback daemon", () => {
    expect(resolveDesktopControlRoute(false, {}).url).toBe("ws://127.0.0.1:8787/v1/control");
    expect(
      resolveDesktopControlRoute(false, {
        OVERSEER_CONTROL_URL: "ws://localhost:18787/v1/control",
      }).environment,
    ).toBe("development");
    expect(
      resolveDesktopControlRoute(false, {
        OVERSEER_CONTROL_URL: "ws://[::1]:18787/v1/control",
      }).environment,
    ).toBe("development");
    expect(() =>
      resolveDesktopControlRoute(false, {
        OVERSEER_CONTROL_URL: SAGA_PRODUCTION_CONTROL_URL,
      }),
    ).toThrow("must be loopback ws");
  });

  test("fails closed unless Saga integration is exact and complete", () => {
    expect(() =>
      resolveDesktopControlRoute(false, { OVERSEER_SAGA_INTEGRATION_READ_ONLY: "1" }),
    ).toThrow(`must equal ${SAGA_INTEGRATION_OPT_IN}`);
    expect(() =>
      resolveDesktopControlRoute(false, {
        OVERSEER_SAGA_INTEGRATION_READ_ONLY: SAGA_INTEGRATION_OPT_IN,
      }),
    ).toThrow("OVERSEER_SAGA_INTEGRATION_CONTROL_URL is required");
    expect(() =>
      resolveDesktopControlRoute(false, {
        OVERSEER_SAGA_INTEGRATION_READ_ONLY: SAGA_INTEGRATION_OPT_IN,
        OVERSEER_SAGA_INTEGRATION_CONTROL_URL: SAGA_PRODUCTION_CONTROL_URL,
      }),
    ).toThrow("OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN is required");
    expect(() =>
      resolveDesktopControlRoute(false, {
        OVERSEER_SAGA_INTEGRATION_READ_ONLY: SAGA_INTEGRATION_OPT_IN,
        OVERSEER_SAGA_INTEGRATION_CONTROL_URL: "wss://example.test/v1/control",
        OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN: "integration-secret",
      }),
    ).toThrow("must target the canonical Saga daemon");
  });

  test("selects the explicit read-only Saga integration route without fallback", () => {
    const route = resolveDesktopControlRoute(false, {
      OVERSEER_SAGA_INTEGRATION_READ_ONLY: SAGA_INTEGRATION_OPT_IN,
      OVERSEER_SAGA_INTEGRATION_CONTROL_URL: SAGA_PRODUCTION_CONTROL_URL,
      OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN: "integration-secret",
      OVERSEER_CONTROL_URL: "ws://127.0.0.1:8787/v1/control",
      OVERSEER_CONTROL_TOKEN: "local-secret",
    });
    expect(route).toEqual({
      environment: "saga-integration",
      url: SAGA_PRODUCTION_CONTROL_URL,
      token: "integration-secret",
    });
    expect(controlHttpBaseUrl(route).toString()).toBe("https://overseer.heliasar.com/");
    expect(() =>
      resolveDesktopControlRoute(false, {
        OVERSEER_RUNTIME_ENVIRONMENT: "production",
        OVERSEER_SAGA_INTEGRATION_READ_ONLY: SAGA_INTEGRATION_OPT_IN,
        OVERSEER_SAGA_INTEGRATION_CONTROL_URL: SAGA_PRODUCTION_CONTROL_URL,
        OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN: "integration-secret",
      }),
    ).toThrow("only available to a local app");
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
