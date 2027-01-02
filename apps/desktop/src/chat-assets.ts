import { protocol } from "electron";

export function registerChatAssets(
  controlBase: () => URL,
  token: () => string | undefined,
  hasSession: (sessionId: string) => boolean,
) {
  protocol.handle("overseer-asset", async (request) => {
    const url = new URL(request.url);
    const parts = url.pathname.split("/");
    if (request.method !== "GET" || url.host !== "session" || parts.length !== 3)
      return new Response(null, { status: 404 });
    const sessionId = decodeURIComponent(parts[1]!);
    const assetId = decodeURIComponent(parts[2]!);
    if (!hasSession(sessionId) || !/^[a-zA-Z0-9_-]+$/.test(assetId))
      return new Response(null, { status: 404 });
    const credential = token();
    if (!credential) return new Response(null, { status: 401 });
    const headers = new Headers({ Authorization: `Bearer ${credential}` });
    const range = request.headers.get("range");
    if (range) headers.set("range", range);
    // Chromium advertises WebP on image loads. Save, share and copy use net.fetch.
    else if (
      !url.searchParams.has("original") &&
      request.headers.get("accept")?.split(",").includes("image/webp")
    )
      headers.set("X-Overseer-Display", "webp");
    const upstream = await fetch(
      new URL(
        `/v1/sessions/${encodeURIComponent(sessionId)}/assets/${encodeURIComponent(assetId)}`,
        controlBase(),
      ),
      { headers, signal: request.signal, redirect: "error" },
    );
    const result = new Headers(upstream.headers);
    if (!result.has("content-security-policy"))
      result.set("content-security-policy", "sandbox; default-src 'none'");
    result.set("x-content-type-options", "nosniff");
    result.set("referrer-policy", "no-referrer");
    return new Response(upstream.body, { status: upstream.status, headers: result });
  });
}
