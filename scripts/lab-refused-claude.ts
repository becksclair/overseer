/**
 * Stands in for Anthropic in a lab daemon that is to have the usual model answer what is typed: it
 * answers every request as Anthropic answers a key that it refuses, and nothing is sent. It is loaded
 * after the spend gate, which would hold back the highest price of such a request before it learnt
 * that it costs nothing.
 */
export function refusingClaude(inner: typeof fetch): typeof fetch {
  const through = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.anthropic.com") return inner(input, init);
    const error = { type: "authentication_error", message: "invalid x-api-key" };
    return Response.json({ type: "error", error }, { status: 401 });
  };
  return Object.assign(through, { preconnect: inner.preconnect }) as typeof fetch;
}

if (process.env.OVERSEER_LAB_REFUSES_CLAUDE) globalThis.fetch = refusingClaude(globalThis.fetch);
