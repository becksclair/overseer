// The flags scripts/build-mac-app.ts compiles overseerd with.
export const COMPILE_FLAGS = [
  "--no-env-file",
  "build",
  "--compile",
  "--aot",
  "--aot-allow-code-from-disk",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];
