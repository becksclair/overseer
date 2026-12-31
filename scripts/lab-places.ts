/**
 * Preloaded into a lab daemon so that her own place search asks the run, which answers as Google
 * Maps with the places of the scene. Nothing is sent to Google.
 */
const run = process.env.OVERSEER_LAB_PLACES_URL;
if (run) {
  if (new URL(run).hostname !== "127.0.0.1")
    throw new Error("OVERSEER_LAB_PLACES_URL must be on 127.0.0.1");
  const inner = globalThis.fetch;
  const through = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "places.googleapis.com") return inner(input, init);
    return inner(new URL(url.pathname, run), init);
  };
  globalThis.fetch = Object.assign(through, { preconnect: inner.preconnect }) as typeof fetch;
}
