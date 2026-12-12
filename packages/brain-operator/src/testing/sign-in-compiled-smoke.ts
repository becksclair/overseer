/**
 * Entry point compiled by `compiled.test.ts` with overseerd's `bun build --compile` flags. Runs
 * `signInToBrain` with Pi's real OpenAI Codex provider, and answers its three auth.openai.com
 * requests in-process (device code, approval poll, token exchange) with synthetic values. Any other
 * request is refused and counted in `outbound`. Prints `RESULT {json}` and returns.
 *
 * `SIGN_IN_ANSWER` is the consent answer (`y` or `n`). With `SIGN_IN_PENDING=1` approval never
 * arrives, and the sign-in is cancelled after the first poll. Production code is unchanged.
 */
import { signInToBrain } from "../sign-in.ts";

const AUTH = "https://auth.openai.com";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const ACCESS = `${encode({ alg: "none" })}.${encode({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct-synthetic" },
})}.synthetic`;

const requests: string[] = [];
const outbound: string[] = [];
const exchanged: Record<string, string> = {};
const controller = new AbortController();
const pending = process.env.SIGN_IN_PENDING === "1";

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    init?.signal?.throwIfAborted();
    requests.push(url.pathname);
    if (url.origin === AUTH && url.pathname === "/api/accounts/deviceauth/usercode")
      return Response.json({
        device_auth_id: "device-synthetic",
        user_code: "WXYZ-1234",
        interval: 1,
      });
    if (url.origin === AUTH && url.pathname === "/api/accounts/deviceauth/token") {
      if (pending) {
        controller.abort();
        return new Response(null, { status: 403 });
      }
      return Response.json({
        authorization_code: "code-synthetic",
        code_verifier: "verifier-synthetic",
      });
    }
    if (url.origin === AUTH && url.pathname === "/oauth/token") {
      Object.assign(exchanged, Object.fromEntries(new URLSearchParams(String(init?.body))));
      return Response.json({
        access_token: ACCESS,
        refresh_token: "refresh-synthetic",
        expires_in: 3600,
      });
    }
    outbound.push(url.host);
    throw new Error("outbound request refused");
  },
  { preconnect: () => {} },
) as typeof fetch;

const codes: unknown[] = [];
const result = await signInToBrain({
  destination: process.env.SIGN_IN_DESTINATION!,
  codexDirectory: process.env.SIGN_IN_CODEX!,
  signal: controller.signal,
  confirm: async () => process.env.SIGN_IN_ANSWER === "y",
  onDeviceCode: (code) => codes.push(code),
}).then(
  (value) => value,
  (error: Error) => ({ status: "failed", error: error.message }),
);
console.log(`RESULT ${JSON.stringify({ result, requests, outbound, exchanged, codes })}`);
