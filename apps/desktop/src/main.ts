import { configureProcessAudioRole } from "./audio-role.ts";

configureProcessAudioRole(process.env);

// Electron and Chromium must not initialize before the process-global stream role is present.
void import("./main-runtime.ts").catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Electron runtime failed to load");
  process.exitCode = 1;
});
