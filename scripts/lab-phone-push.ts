/**
 * Preloaded into a lab daemon so that its pushes to a phone reach the run, which answers as the
 * phone. Nothing is signed in and nothing is sent to Firebase.
 */
import { GoogleAuth } from "../apps/control/node_modules/google-auth-library";

const run = process.env.OVERSEER_LAB_PUSH_URL;
if (run) {
  if (new URL(run).hostname !== "127.0.0.1")
    throw new Error("OVERSEER_LAB_PUSH_URL must be on 127.0.0.1");
  GoogleAuth.prototype.getAccessToken = async () => "lab";
  const inner = globalThis.fetch;
  const through = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "fcm.googleapis.com") return inner(input, init);
    return inner(run, { method: "POST", body: String(init?.body) });
  };
  globalThis.fetch = Object.assign(through, { preconnect: inner.preconnect }) as typeof fetch;
}
