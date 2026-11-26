import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.heliasar.overseer",
  appName: "Overseer",
  webDir: "dist",
  // Plugin arguments include live WebRTC descriptions and provider messages.
  loggingBehavior: "none",
};

export default config;
