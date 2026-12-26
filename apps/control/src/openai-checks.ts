import { LiveCreditsExhausted, liveSessionRefusal } from "@overseer/provider-openai";

/** Decisions and Responses share the daemon's account. Report exhaustion once until a check succeeds. */
export function openAiChecks(log: (message: string) => void) {
  let exhausted = false;
  const wrap = (send: typeof fetch = fetch) =>
    Object.assign(async (...request: Parameters<typeof fetch>) => {
      const response = await send(...request);
      if (response.ok) exhausted = false;
      if (response.status === 429) {
        const refusal = await liveSessionRefusal(response);
        if (refusal instanceof LiveCreditsExhausted) {
          if (!exhausted)
            log("OpenAI background checks unavailable: the account is out of credits.");
          exhausted = true;
          throw refusal;
        }
      }
      return response;
    }, send);
  return {
    wrap,
    report(other: (error: unknown) => void) {
      return (error: unknown) => {
        if (!(error instanceof LiveCreditsExhausted)) other(error);
      };
    },
  };
}
