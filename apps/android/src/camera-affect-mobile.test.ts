import { describe, expect, test } from "bun:test";
import { makeVisualSample, type AffectTriggerSnapshot } from "@overseer/camera-affect";
import {
  createMobileCameraAffectRuntime,
  type MobileAffectStatusPayload,
} from "./camera-affect-mobile.ts";

describe("createMobileCameraAffectRuntime", () => {
  test("warms up baseline, reports baselineReady status at zero judge cost, and fires sustained delta triggers", () => {
    let now = 1_000;
    const triggers: AffectTriggerSnapshot[] = [];
    const statuses: MobileAffectStatusPayload[] = [];

    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async (_cameraId, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
      postAffectStatus: async (_cameraId, status) => {
        statuses.push(status);
        return { accepted: true };
      },
    });

    runtime.syncCameraState({
      active: true,
      cameraId: "11111111-1111-1111-1111-111111111111",
      facing: "user",
      affectAvailable: true,
    });
    expect(runtime.active()).toBe(true);
    expect(runtime.baselineReady()).toBe(false);
    expect(statuses).toEqual([{ active: true, baselineReady: false, ownerGateStatus: "disabled" }]);

    // Feed 10 s of neutral front-camera samples -> baselineReady flips true with zero triggers.
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      now = 1_000 + atMs;
      runtime.pushNativeSample({
        cameraId: "11111111-1111-1111-1111-111111111111",
        sample: makeVisualSample({
          atMs,
          blendshapes: { browDownLeft: 0.05, browDownRight: 0.05 },
        }),
        pose: { facing: "user", pitchDeg: 0, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(runtime.baselineReady()).toBe(true);
    expect(triggers).toHaveLength(0);
    expect(statuses.some((s) => s.active && s.baselineReady)).toBe(true);

    // Sustained brow furrow for 7 s -> fires sustained_delta trigger.
    for (let atMs = 10_100; atMs <= 18_000; atMs += 100) {
      now = 1_000 + atMs;
      runtime.pushNativeSample({
        cameraId: "11111111-1111-1111-1111-111111111111",
        sample: makeVisualSample({
          atMs,
          blendshapes: { browDownLeft: 0.55, browDownRight: 0.55 },
        }),
        pose: { facing: "user", pitchDeg: 0, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(triggers.length).toBeGreaterThanOrEqual(1);
    expect(triggers[0]!.reason).toBe("sustained_delta");
    expect(triggers[0]!.baselineReady).toBe(true);

    runtime.stop();
    expect(runtime.active()).toBe(false);
    expect(runtime.baselineReady()).toBe(false);
  });

  test("compensates head pitch for a tilted iPad stand so prop angle never triggers false droop", () => {
    let now = 0;
    const triggers: AffectTriggerSnapshot[] = [];
    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async (_cameraId, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
    });

    runtime.syncCameraState({
      active: true,
      cameraId: "22222222-2222-2222-2222-222222222222",
      facing: "user",
      affectAvailable: true,
    });

    // Warm up upright on level desk.
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "22222222-2222-2222-2222-222222222222",
        sample: makeVisualSample({ atMs, headPose: { pitchDeg: 0, yawDeg: 0, rollDeg: 0 } }),
        pose: { facing: "user", pitchDeg: 0, rollDeg: 0, angularVelDegPerSec: 0 },
      });
    }

    // Now tilt the iPad stand +25° upward (making camera-relative head pitch read -25° or vice
    // versa when head stays level in world space): world-level head has cam pitch = -25° when
    // devicePitch = +25° (`Rx(+25) * Rx(-25) = I`), producing 0° droop after compensation.
    for (let atMs = 10_100; atMs <= 20_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "22222222-2222-2222-2222-222222222222",
        sample: makeVisualSample({ atMs, headPose: { pitchDeg: -25, yawDeg: 0, rollDeg: 0 } }),
        pose: { facing: "user", pitchDeg: 25, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(triggers).toHaveLength(0);
  });

  test("pauses and resets on rear camera and drops frames during heavy IMU walking shake", () => {
    let now = 0;
    const triggers: AffectTriggerSnapshot[] = [];
    const statuses: MobileAffectStatusPayload[] = [];
    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async (_cameraId, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
      postAffectStatus: async (_cameraId, status) => {
        statuses.push(status);
        return { accepted: true };
      },
    });

    runtime.syncCameraState({
      active: true,
      cameraId: "33333333-3333-3333-3333-333333333333",
      facing: "user",
      affectAvailable: true,
    });
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "33333333-3333-3333-3333-333333333333",
        sample: makeVisualSample({ atMs }),
        pose: { facing: "user", pitchDeg: 0, rollDeg: 0, angularVelDegPerSec: 2 },
      });
    }
    expect(runtime.baselineReady()).toBe(true);

    // Heavy shake (>= 35 deg/s) drops blurred expressions instead of firing false triggers.
    for (let atMs = 10_100; atMs <= 18_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "33333333-3333-3333-3333-333333333333",
        sample: makeVisualSample({
          atMs,
          blendshapes: { browDownLeft: 0.8, browDownRight: 0.8 },
        }),
        pose: { facing: "user", pitchDeg: 0, rollDeg: 0, angularVelDegPerSec: 55 },
      });
    }
    expect(triggers).toHaveLength(0);

    // Flip to rear camera -> pauses affect, resets baseline, and posts active=false status.
    runtime.syncCameraState({
      active: true,
      cameraId: "33333333-3333-3333-3333-333333333333",
      facing: "environment",
      affectAvailable: true,
    });
    expect(runtime.active()).toBe(false);
    expect(runtime.baselineReady()).toBe(false);
    expect(statuses.at(-1)).toEqual({
      active: false,
      baselineReady: false,
      ownerGateStatus: "disabled",
    });

    // Late front-labeled samples while flipped to rear are ignored.
    runtime.pushNativeSample({
      cameraId: "33333333-3333-3333-3333-333333333333",
      sample: makeVisualSample({
        atMs: 18_200,
        blendshapes: { browDownLeft: 0.9, browDownRight: 0.9 },
      }),
      pose: { facing: "user", pitchDeg: 0, rollDeg: 0, angularVelDegPerSec: 0 },
    });
    expect(triggers).toHaveLength(0);
  });

  test("masks lower-face mouth motion during user speech via WebRTC inputLevel and transcript deltas", () => {
    let now = 0;
    const triggers: AffectTriggerSnapshot[] = [];
    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async (_cameraId, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
    });

    runtime.syncCameraState({
      active: true,
      cameraId: "44444444-4444-4444-4444-444444444444",
      facing: "user",
      affectAvailable: true,
    });

    // Warm up silent neutral baseline.
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      now = atMs;
      runtime.noteAudioLevel(0.005, false, false);
      runtime.pushNativeSample({
        cameraId: "44444444-4444-4444-4444-444444444444",
        sample: makeVisualSample({ atMs }),
      });
    }
    expect(runtime.baselineReady()).toBe(true);

    // Speak actively with wide jaw/mouth motion -> lower-face motion is speech-masked (no false yawn/smile/frown trigger).
    for (let atMs = 10_100; atMs <= 18_000; atMs += 100) {
      now = atMs;
      runtime.noteAudioLevel(0.22, false, false);
      runtime.pushNativeSample({
        cameraId: "44444444-4444-4444-4444-444444444444",
        sample: makeVisualSample({
          atMs,
          blendshapes: { jawOpen: 0.55, mouthFrownLeft: 0.4, mouthFrownRight: 0.4 },
        }),
      });
    }
    expect(triggers).toHaveLength(0);

    // Silence at true 250 ms polling intervals (18_250, 18_500, ...) so the first silence poll
    // lands inside AUDIO_LEVEL_HOLD_MS (350 ms). Speech must unmask after 350 ms rather than
    // self-re-latching, letting a subsequent sustained silent smile trigger cleanly.
    for (let atMs = 18_050; atMs <= 27_000; atMs += 50) {
      now = atMs;
      if ((atMs - 18_000) % 250 === 0) runtime.noteAudioLevel(0.005, false, false);
      if ((atMs - 18_000) % 100 === 0) {
        runtime.pushNativeSample({
          cameraId: "44444444-4444-4444-4444-444444444444",
          sample: makeVisualSample({
            atMs,
            blendshapes: { mouthSmileLeft: 0.7, mouthSmileRight: 0.7 },
          }),
        });
      }
    }
    expect(triggers.length).toBeGreaterThanOrEqual(1);
    expect(triggers[0]!.hypotheses[0]?.state).toBe("amused");
    runtime.stop();
  });

  test("retries rejected startup 409 / transient status reports instead of locking lastStatusKey", async () => {
    let now = 0;
    const attempts: Array<{ active: boolean; baselineReady: boolean; accepted: boolean }> = [];
    let allowAccept = false;

    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async () => ({ accepted: true }),
      postAffectStatus: async (_cameraId, status) => {
        const accepted = allowAccept;
        attempts.push({ active: status.active, baselineReady: status.baselineReady, accepted });
        return { accepted };
      },
    });

    // Startup status races ahead of first scene frame and gets 409 ({ accepted: false }).
    runtime.syncCameraState({
      active: true,
      cameraId: "55555555-5555-5555-5555-555555555555",
      facing: "user",
      affectAvailable: true,
    });
    await Bun.sleep(0);
    expect(attempts).toEqual([{ active: true, baselineReady: false, accepted: false }]);

    // After backoff once first scene frame has registered camera, status retries and succeeds.
    allowAccept = true;
    now = 1_600;
    runtime.pushNativeSample({
      cameraId: "55555555-5555-5555-5555-555555555555",
      sample: makeVisualSample({ atMs: 1_600 }),
    });
    await Bun.sleep(0);
    expect(attempts).toEqual([
      { active: true, baselineReady: false, accepted: false },
      { active: true, baselineReady: false, accepted: true },
    ]);

    // Once confirmed, same status does not spam retries.
    now = 5_000;
    runtime.pushNativeSample({
      cameraId: "55555555-5555-5555-5555-555555555555",
      sample: makeVisualSample({ atMs: 5_000 }),
    });
    await Bun.sleep(0);
    expect(attempts).toHaveLength(2);
    runtime.stop();
  });

  test("keeps scene clock monotonic when Vision lags behind audio polling and compensates tilted gaze on propped iPad", () => {
    let now = 0;
    const triggers: AffectTriggerSnapshot[] = [];
    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async (_cameraId, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
    });

    runtime.syncCameraState({
      active: true,
      cameraId: "66666666-6666-6666-6666-666666666666",
      facing: "user",
      affectAvailable: true,
    });

    // Warm up on a +30° propped iPad stand where uncompensated camera pitch reads -30° (would look off-screen).
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "66666666-6666-6666-6666-666666666666",
        sample: makeVisualSample({
          atMs,
          headPose: { pitchDeg: -30, yawDeg: 0, rollDeg: 0 },
          gaze: { x: 0, y: -0.43, onScreen: false },
        }),
        pose: { facing: "user", pitchDeg: 30, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }

    // Audio arrives 80 ms after visual frame, extrapolating scene clock ahead; next delayed Vision
    // sample arrives with a slightly smaller raw.atMs -> monotonic clamp preserves speech masking.
    for (let step = 0; step < 80; step += 1) {
      const base = 10_100 + step * 100;
      now = base + 80;
      runtime.noteAudioLevel(0.25, false, false);
      now = base + 90;
      runtime.pushNativeSample({
        cameraId: "66666666-6666-6666-6666-666666666666",
        sample: makeVisualSample({
          atMs: base + 30, // lags behind extrapolated acoustic timestamp (base + 80)
          blendshapes: { jawOpen: 0.6, mouthFrownLeft: 0.45, mouthFrownRight: 0.45 },
          headPose: { pitchDeg: -30, yawDeg: 0, rollDeg: 0 },
          gaze: { x: 0, y: -0.43, onScreen: false },
        }),
        pose: { facing: "user", pitchDeg: 30, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(triggers).toHaveLength(0);

    // Silence after speaking on the same +30° propped stand with raw off-screen gaze:
    // device-pose compensation restores on-screen gaze so the emitted trigger reports gazeAwayRatio === 0.
    for (let atMs = 18_500; atMs <= 27_000; atMs += 100) {
      now = atMs;
      runtime.noteAudioLevel(0.005, false, false);
      runtime.pushNativeSample({
        cameraId: "66666666-6666-6666-6666-666666666666",
        sample: makeVisualSample({
          atMs,
          blendshapes: { mouthSmileLeft: 0.72, mouthSmileRight: 0.72 },
          headPose: { pitchDeg: -30, yawDeg: 0, rollDeg: 0 },
          gaze: { x: 0, y: -0.43, onScreen: false },
        }),
        pose: { facing: "user", pitchDeg: 30, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(triggers.length).toBeGreaterThanOrEqual(1);
    expect(triggers[0]!.deltas.gazeAwayRatio).toBe(0);
    runtime.stop();
  });

  test("clears spurious raw headInHands cue when device-pose compensation brings pitch below 22 deg", () => {
    let now = 0;
    const triggers: AffectTriggerSnapshot[] = [];
    const runtime = createMobileCameraAffectRuntime({
      nowMs: () => now,
      postAffect: async (_cameraId, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
    });

    runtime.syncCameraState({
      active: true,
      cameraId: "77777777-7777-7777-7777-777777777777",
      facing: "user",
      affectAvailable: true,
    });

    // Warm up on a downward-angled iPad (-30° device pitch) where level head reads +30° in camera frame.
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "77777777-7777-7777-7777-777777777777",
        sample: makeVisualSample({
          atMs,
          headPose: { pitchDeg: 30, yawDeg: 0, rollDeg: 0 },
        }),
        pose: { facing: "user", pitchDeg: -30, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(runtime.baselineReady()).toBe(true);

    // Sustained raw headInHands from uncompensated +30° camera pitch must be cleared because
    // compensated head pitch is 0° (< 22°), preventing a false acute_distress_candidate trigger.
    for (let atMs = 10_100; atMs <= 18_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "77777777-7777-7777-7777-777777777777",
        sample: makeVisualSample({
          atMs,
          headPose: { pitchDeg: 30, yawDeg: 0, rollDeg: 0 },
          handFace: { handNearFace: true, headInHands: true, confidence: 0.75 },
        }),
        pose: { facing: "user", pitchDeg: -30, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(triggers).toHaveLength(0);

    // When the user genuinely bows their head so compensated pitch >= 22° (raw +58° + device -30° = +28°),
    // headInHands is preserved and fires acute_distress_candidate.
    for (let atMs = 18_100; atMs <= 24_000; atMs += 100) {
      now = atMs;
      runtime.pushNativeSample({
        cameraId: "77777777-7777-7777-7777-777777777777",
        sample: makeVisualSample({
          atMs,
          headPose: { pitchDeg: 58, yawDeg: 0, rollDeg: 0 },
          handFace: { handNearFace: true, headInHands: true, confidence: 0.75 },
        }),
        pose: { facing: "user", pitchDeg: -30, rollDeg: 0, angularVelDegPerSec: 1 },
      });
    }
    expect(triggers.some((trigger) => trigger.reason === "acute_distress_candidate")).toBe(true);
    runtime.stop();
  });
});
