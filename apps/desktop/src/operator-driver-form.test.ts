import { describe, expect, test } from "bun:test";
import type { OperatorDriverSetting } from "@overseer/protocol";
import { type DriverView, ENVIRONMENT_DRIVER, operatorDriverForm } from "./operator-driver-form.ts";

const setting = (overrides: Partial<OperatorDriverSetting> = {}): OperatorDriverSetting => ({
  revision: 1,
  override: null,
  environment: "brain",
  effective: "brain",
  brain_credentials_configured: true,
  ...overrides,
});

function harness(daemon: { current: OperatorDriverSetting }) {
  const puts: unknown[] = [];
  const views: DriverView[] = [];
  const notes: string[] = [];
  const form = operatorDriverForm({
    get: async () => ({ available: true, body: daemon.current }),
    put: async (body) => {
      puts.push(body);
      const { expectedRevision, driver } = body as { expectedRevision: number; driver: null };
      if (expectedRevision !== daemon.current.revision)
        return { available: false, reason: "stale", code: "revision_conflict" };
      daemon.current = setting({
        ...daemon.current,
        revision: expectedRevision + 1,
        override: driver,
        effective: driver ?? daemon.current.environment,
      });
      return { available: true, body: daemon.current };
    },
    render: (view) => views.push(view),
    note: (text) => notes.push(text),
  });
  return { form, puts, views, notes };
}

describe("operator driver form", () => {
  test("clearing a T3 override shows when the inherited Brain needs a credential", async () => {
    const { form, views, notes } = harness({
      current: setting({ override: "t3", effective: "t3", brain_credentials_configured: false }),
    });
    await form.load();
    expect(views[0]?.choices[0]).toMatchObject({
      disabled: false,
      label: "Environment (Brain · no credential configured)",
    });
    expect(views[0]?.choices[2]?.disabled).toBe(true);
    await form.save(ENVIRONMENT_DRIVER);
    expect(notes.at(-1)).toContain("Brain · no credential configured");
  });

  test("the configured Fireworks route is visible for both Environment and Brain", async () => {
    const { form, views, notes } = harness({
      current: setting({ environment: "brain", effective: "brain", brain_provider: "fireworks" }),
    });
    await form.load();
    expect(views[0]?.choices.map((choice) => choice.label)).toEqual([
      "Environment (Brain · Fireworks)",
      "T3 Code",
      "Brain · Fireworks",
    ]);
    await form.save("brain");
    expect(notes.at(-1)).toContain("Brain · Fireworks");
  });
  test("shows the environment as a real choice and saves it as a clear", async () => {
    const daemon = { current: setting({ revision: 3, override: "t3", effective: "t3" }) };
    const { form, puts, views, notes } = harness(daemon);
    await form.load();
    expect(views.at(-1)?.selected).toBe("t3");
    expect(views.at(-1)?.choices[0]).toEqual({
      value: ENVIRONMENT_DRIVER,
      label: "Environment (Brain)",
      disabled: false,
    });
    await form.save(ENVIRONMENT_DRIVER);
    expect(puts).toEqual([{ expectedRevision: 3, driver: null }]);
    expect(views.at(-1)?.selected).toBe(ENVIRONMENT_DRIVER);
    expect(notes.at(-1)).toContain("Brain");
  });

  test("shows an explicit T3 environment choice when configured", async () => {
    const { form, views } = harness({
      current: setting({ environment: "t3", effective: "t3" }),
    });
    await form.load();
    expect(views.at(-1)?.selected).toBe(ENVIRONMENT_DRIVER);
    expect(views.at(-1)?.choices[0]).toEqual({
      value: ENVIRONMENT_DRIVER,
      label: "Environment (T3 Code)",
      disabled: false,
    });
  });

  test("a conflict shows the newer choice once and the next save uses its revision", async () => {
    const daemon = { current: setting() };
    const { form, puts, views, notes } = harness(daemon);
    await form.load();
    daemon.current = setting({ revision: 2, override: "brain", effective: "brain" });

    await form.save("t3");
    expect(puts).toEqual([{ expectedRevision: 1, driver: "t3" }]);
    expect(views.at(-1)?.selected).toBe("brain");
    expect(notes.at(-1)).toBe("Changed elsewhere; review the current choice and save again");

    await form.save("t3");
    expect(puts.at(-1)).toEqual({ expectedRevision: 2, driver: "t3" });
    expect(daemon.current).toMatchObject({ revision: 3, override: "t3" });
  });

  test("Brain stays disabled without a credential even while it is the saved choice", async () => {
    const { form, views } = harness({
      current: setting({ override: "brain", brain_credentials_configured: false }),
    });
    await form.load();
    expect(views.at(-1)?.selected).toBe("brain");
    expect(views.at(-1)?.choices.at(-1)).toEqual({
      value: "brain",
      label: "Brain · no credential configured",
      disabled: true,
    });
  });
});
