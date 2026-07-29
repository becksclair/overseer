import { describe, expect, test } from "bun:test";
import {
  configureProcessAudioRole,
  OVERSEER_AUDIO_ROLE,
  PULSE_MEDIA_ROLE_ENV,
} from "./audio-role.ts";

describe("Electron audio role bootstrap", () => {
  test("sets the declared Assistant role before runtime import", () => {
    const environment: NodeJS.ProcessEnv = { [PULSE_MEDIA_ROLE_ENV]: "music" };
    configureProcessAudioRole(environment);
    expect(environment[PULSE_MEDIA_ROLE_ENV]).toBe(OVERSEER_AUDIO_ROLE);
  });
});
