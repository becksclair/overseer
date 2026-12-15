/**
 * A daemon process that `sky-cua-client.test.ts` kills during a capture: `capture <socket> <target>`
 * captures one window, and anything else is the real overseerd command line, which a compiled copy
 * of this file starts for its cleanup. Test support only; the daemon never imports it.
 */
import { main } from "./main.ts";
import { captureSkyCuaWindow } from "./sky-cua-client.ts";

const [mode, socketPath, target] = process.argv.slice(2);
if (mode === "capture")
  await captureSkyCuaWindow(socketPath!, JSON.parse(target!), new AbortController().signal);
else await main();
