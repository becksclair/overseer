import { runEmulatorAcceptance } from "./android-emulator.ts";

if (process.env.OVERSEER_ANDROID_OPENAI_CODING_EMULATOR_ACCEPTANCE !== "1")
  throw new Error("Set OVERSEER_ANDROID_OPENAI_CODING_EMULATOR_ACCEPTANCE=1");

await runEmulatorAcceptance({
  name: "Android OpenAI coding",
  avd: process.env.OVERSEER_ANDROID_ACCEPTANCE_AVD ?? "Pixel_9a",
  inputSeconds: 45,
  installEnv: {
    VITE_OVERSEER_ANDROID_ACCEPTANCE_OPENAI_SENDONLY:
      process.env.OVERSEER_ANDROID_OPENAI_SENDONLY_DIAGNOSTIC ?? "0",
  },
  script: "spike:android-openai-coding",
  scriptEnv: { OVERSEER_ANDROID_OPENAI_CODING_ACCEPTANCE: "1" },
});
