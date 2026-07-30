import { configureProcessAudioRole } from "./audio-role.ts";

configureProcessAudioRole(process.env);

// Electron and Chromium must not initialize before either process-global bootstrap has run.
void import("electron-wayland-clickthrough/early")
  .then(() => import("./main-runtime.ts"))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Electron runtime failed to load");
    process.exitCode = 1;
  });
