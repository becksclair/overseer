import { runEmulatorAcceptance } from "./android-emulator.ts";

if (process.env.OVERSEER_ANDROID_GEMINI_EMULATOR_ACCEPTANCE !== "1")
  throw new Error("Set OVERSEER_ANDROID_GEMINI_EMULATOR_ACCEPTANCE=1");

await runEmulatorAcceptance({
  name: "Android Gemini",
  avd: process.env.OVERSEER_ANDROID_ACCEPTANCE_AVD ?? "Medium_Phone_API_36.1",
  script: "spike:android-gemini-physical",
  scriptEnv: {
    OVERSEER_ANDROID_GEMINI_PHYSICAL_ACCEPTANCE: "1",
    OVERSEER_ANDROID_ACCEPTANCE_HOST_TTS: "1",
  },
});
