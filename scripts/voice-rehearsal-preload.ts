/**
 * Preloaded into a test daemon to put its live sessions on the local rehearsal line
 * (`voice-rehearsal.ts`) instead of GPT-Live. Only the live endpoints move. Decisions, the Brain
 * and every other request go where they always go, and nothing in the daemon changes.
 */
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";

/** Told in the daemon's log, for whoever compares to see that it holds. */
export const WITHOUT_MENU_READER = "Phone menus are left to her work";
const LIVE = "https://api.openai.com/v1/live/";
const line = process.env.OVERSEER_VOICE_REHEARSAL_URL;
/** To compare a call with one on which the keys of a phone menu are left to her. */
const withoutMenuReader = Boolean(process.env.OVERSEER_REHEARSAL_WITHOUT_MENU_READER);

if (line) {
  if (new URL(line).hostname !== "127.0.0.1")
    throw new Error("OVERSEER_VOICE_REHEARSAL_URL must be on 127.0.0.1");
  type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
  type Gateway = { opts: { baseUrl?: string; fetch?: Fetch } };
  const { prototype } = OpenAiLiveGateway;
  const { createCall } = prototype;

  prototype.createCall = function (offered) {
    const input = withoutMenuReader ? { ...offered, errand: undefined } : offered;
    const { opts } = this as unknown as Gateway;
    if (opts.baseUrl !== line) {
      const elsewhere: Fetch = opts.fetch ?? fetch;
      opts.baseUrl = line;
      opts.fetch = (url, init) =>
        url.startsWith(LIVE)
          ? fetch(`${line}/v1/live/${url.slice(LIVE.length)}`, {
              ...init,
              // The line needs no key, so it never gets one.
              headers: { "content-type": "application/json" },
            })
          : elsewhere(url, init);
    }
    return createCall.call(this, input);
  };
  console.log("Live sessions are on the rehearsal line");
  if (withoutMenuReader) console.log(WITHOUT_MENU_READER);
}
