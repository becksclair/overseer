import { describe, expect, test } from "bun:test";
import type { CameraSettings } from "@overseer/protocol";
import {
  cameraSettingsForm,
  cameraSettingsView,
  type CameraSettingsView,
} from "./camera-settings-form.ts";

describe("cameraSettingsView", () => {
  test("reflects capability and camera-off note", () => {
    expect(
      cameraSettingsView({
        revision: 1,
        camera_enabled: true,
        camera_capable: true,
      }),
    ).toEqual({
      cameraChecked: true,
      cameraDisabled: false,
      note: "Applies immediately to voice calls.",
    });

    expect(
      cameraSettingsView({
        revision: 2,
        camera_enabled: false,
        camera_capable: true,
      }),
    ).toEqual({
      cameraChecked: false,
      cameraDisabled: false,
      note: "Camera is off.",
    });

    expect(
      cameraSettingsView({
        revision: 3,
        camera_enabled: true,
        camera_capable: false,
      }),
    ).toEqual({
      cameraChecked: false,
      cameraDisabled: true,
      note: "Unavailable — remove OVERSEER_CAMERA=0 in daemon.env to enable live camera.",
    });
  });
});

describe("cameraSettingsForm", () => {
  test("loads, saves camera toggle immediately, and reloads on revision conflict", async () => {
    const views: CameraSettingsView[] = [];
    const notes: string[] = [];
    const synced: CameraSettings[] = [];
    const puts: unknown[] = [];
    let current: CameraSettings = {
      revision: 1,
      camera_enabled: true,
      camera_capable: true,
    };

    const form = cameraSettingsForm({
      get: async () => ({ available: true, body: current }),
      put: async (body) => {
        puts.push(body);
        const input = body as { expectedRevision: number; camera_enabled: boolean };
        if (input.expectedRevision !== current.revision) {
          return { available: false, code: "revision_conflict", reason: "stale" };
        }
        current = {
          ...current,
          revision: current.revision + 1,
          camera_enabled: input.camera_enabled,
        };
        return { available: true, body: current };
      },
      render: (view) => views.push(view),
      note: (text) => notes.push(text),
      onSync: (setting) => synced.push(setting),
    });

    await form.load();
    expect(views.at(-1)?.cameraChecked).toBe(true);
    expect(synced.at(-1)?.revision).toBe(1);

    await form.update({ cameraEnabled: false });
    expect(puts).toEqual([{ expectedRevision: 1, camera_enabled: false }]);
    expect(notes.at(-1)).toContain("Saved");
    expect(synced.at(-1)?.camera_enabled).toBe(false);
    expect(views.at(-1)?.cameraChecked).toBe(false);

    // Simulate out-of-band update causing a revision conflict on next toggle.
    current = { ...current, revision: 5, camera_enabled: true };
    await form.update({ cameraEnabled: false });
    expect(notes.at(-1)).toContain("Changed elsewhere");
    expect(views.at(-1)?.cameraChecked).toBe(true);
    expect(synced.at(-1)?.revision).toBe(5);
  });

  test("drops stale load results that resolve after a newer update starts", async () => {
    let resolveGet!: (value: { available: true; body: CameraSettings }) => void;
    const views: CameraSettingsView[] = [];
    const initial: CameraSettings = {
      revision: 1,
      camera_enabled: true,
      camera_capable: true,
    };
    const updated: CameraSettings = {
      ...initial,
      revision: 2,
      camera_enabled: false,
    };
    let getCalls = 0;

    const form = cameraSettingsForm({
      get: () => {
        getCalls += 1;
        if (getCalls === 1) return Promise.resolve({ available: true, body: initial });
        return new Promise((resolve) => {
          resolveGet = resolve;
        });
      },
      put: async () => ({ available: true, body: updated }),
      render: (view) => views.push(view),
      note: () => {},
    });

    await form.load();
    const slowLoad = form.load();
    await form.update({ cameraEnabled: false });
    resolveGet({ available: true, body: initial });
    await slowLoad;

    expect(views.at(-1)?.cameraChecked).toBe(false);
  });
});
