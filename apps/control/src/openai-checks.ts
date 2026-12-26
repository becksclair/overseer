import { LiveCreditsExhausted, liveSessionRefusal } from "@overseer/provider-openai";

/** Live and background checks share one account. Report exhaustion once until either succeeds. */
export function openAiChecks(log: (message: string) => void) {
  let exhausted = false;
  const recovered = () => {
    exhausted = false;
  };
  const wrap = (send: typeof fetch = fetch) =>
    Object.assign(async (...request: Parameters<typeof fetch>) => {
      const response = await send(...request);
      if (response.ok) recovered();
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
    recovered,
    report(record: (error: unknown) => void) {
      return (error: unknown) => {
        if (error instanceof LiveCreditsExhausted) {
          if (exhausted) return;
          exhausted = true;
        }
        record(error);
      };
    },
  };
}
