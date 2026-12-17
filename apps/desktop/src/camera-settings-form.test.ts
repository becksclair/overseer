import { describe, expect, test } from "bun:test";
import type { CameraSettings } from "@overseer/protocol";
import {
  cameraSettingsForm,
  cameraSettingsView,
  type CameraSettingsView,
} from "./camera-settings-form.ts";

describe("cameraSettingsView", () => {
  test("reflects capability, dependent affect disable states, and priority of camera-off note", () => {
    expect(
      cameraSettingsView({
        revision: 1,
        camera_enabled: true,
        affect_enabled: true,
        camera_capable: true,
        affect_capable: true,
      }),
    ).toMatchObject({
      cameraChecked: true,
      cameraDisabled: false,
      affectChecked: true,
      affectDisabled: false,
    });

    expect(
      cameraSettingsView({
        revision: 2,
        camera_enabled: false,
        affect_enabled: true,
        camera_capable: true,
        affect_capable: false,
      }),
    ).toMatchObject({
      cameraChecked: false,
      cameraDisabled: false,
      affectChecked: false,
      affectDisabled: true,
      note: "Camera and affect awareness are off.",
    });

    expect(
      cameraSettingsView({
        revision: 1,
        camera_enabled: true,
        affect_enabled: true,
        camera_capable: false,
        affect_capable: false,
      }),
    ).toMatchObject({
      cameraChecked: false,
      cameraDisabled: true,
      affectChecked: false,
      affectDisabled: true,
    });
  });
});

describe("cameraSettingsForm", () => {
  test("loads settings, saves updates with expectedRevision, and syncs on load, save, and conflict reload", async () => {
    const views: CameraSettingsView[] = [];
    const notes: string[] = [];
    const synced: CameraSettings[] = [];
    const puts: unknown[] = [];
    let current: CameraSettings = {
      revision: 1,
      camera_enabled: true,
      affect_enabled: true,
      camera_capable: true,
      affect_capable: true,
    };

    const form = cameraSettingsForm({
      get: async () => ({ available: true, body: current }),
      put: async (body) => {
        puts.push(body);
        const input = body as {
          expectedRevision: number;
          camera_enabled: boolean;
          affect_enabled: boolean;
        };
        if (input.expectedRevision !== current.revision) {
          return { available: false, reason: "Conflict", code: "revision_conflict" };
        }
        current = {
          ...current,
          revision: current.revision + 1,
          camera_enabled: input.camera_enabled,
          affect_enabled: input.affect_enabled,
        };
        return { available: true, body: current };
      },
      render: (view) => views.push(view),
      note: (text) => notes.push(text),
      onSync: (setting) => synced.push(setting),
    });

    await form.load();
    expect(views.at(-1)?.affectChecked).toBe(true);
    expect(synced).toHaveLength(1);

    await form.update({ affectEnabled: false });
    expect(puts).toEqual([{ expectedRevision: 1, camera_enabled: true, affect_enabled: false }]);
    expect(synced).toHaveLength(2);
    expect(synced.at(-1)?.affect_enabled).toBe(false);
    expect(views.at(-1)?.affectChecked).toBe(false);
    expect(notes.at(-1)).toContain("Saved");

    // Simulate external revision bump -> reloads cleanly on 409 conflict and invokes onSync.
    current = { ...current, revision: 5, affect_enabled: true };
    await form.update({ cameraEnabled: false });
    expect(notes.at(-1)).toContain("Changed elsewhere");
    expect(views.at(-1)?.affectChecked).toBe(true);
    expect(synced).toHaveLength(3);
    expect(synced.at(-1)?.revision).toBe(5);
  });

  test("discards a stale in-flight load that resolves after an update starts", async () => {
    const views: CameraSettingsView[] = [];
    const notes: string[] = [];
    const staleLoad = Promise.withResolvers<{ available: true; body: CameraSettings }>();
    let getCalls = 0;
    const initial: CameraSettings = {
      revision: 1,
      camera_enabled: true,
      affect_enabled: true,
      camera_capable: true,
      affect_capable: true,
    };
    const updated: CameraSettings = {
      ...initial,
      revision: 2,
      affect_enabled: false,
    };

    const form = cameraSettingsForm({
      get: async () => {
        getCalls += 1;
        return getCalls === 1 ? { available: true, body: initial } : staleLoad.promise;
      },
      put: async () => ({ available: true, body: updated }),
      render: (view) => views.push(view),
      note: (text) => notes.push(text),
    });

    await form.load();
    const overlappingLoad = form.load();
    await form.update({ affectEnabled: false });
    staleLoad.resolve({ available: true, body: initial });
    await overlappingLoad;

    expect(views.at(-1)?.affectChecked).toBe(false);
    expect(notes.at(-1)).toContain("Saved");
  });
});
