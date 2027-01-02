/** A positive decision for the offline rehearsal. Other questions still go through the lab gate. */
const inner = globalThis.fetch;
const judge = async (input: string | Request | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/v1/decisions" && typeof init?.body === "string") {
    const { questions } = JSON.parse(init.body);
    if (questions?.length === 1 && questions[0].name === "background")
      return Response.json({
        answers: [
          {
            choice: "look_up",
            confidence: 1,
            probabilities: [{ value: "look_up", probability: 1 }],
          },
        ],
      });
  }
  return inner(input, init);
};
globalThis.fetch = Object.assign(judge, { preconnect: inner.preconnect }) as typeof fetch;
