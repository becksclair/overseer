import { describe, expect, test } from "bun:test";
import {
  controlHttpBaseUrl,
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
});
