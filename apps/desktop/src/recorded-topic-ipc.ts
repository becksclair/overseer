import type { DesktopControlRoute } from "./control-routing.ts";

type Target = {
  instance?: string;
  route?: DesktopControlRoute;
  ownedRoute?: DesktopControlRoute;
  trustedPage: boolean;
};

// The renderer never supplies the instance credential or the destination. Do not
// attach it to general HTTP traffic, including other requests to a remote daemon.
export function recordedTopicIpc<Event, Result>(
  target: (event: Event) => Target,
  request: (path: string, init: { headers: Record<string, string> }) => Result,
) {
  function headers(event: Event): Record<string, string> {
    const { instance, route, ownedRoute, trustedPage } = target(event);
    if (!instance || !trustedPage || !route || route !== ownedRoute) return {};
    const url = new URL(route.url);
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1") return {};
    return { "X-Overseer-Desktop-Instance": instance };
  }
  return {
    status(event: Event) {
      return request("/v1/sessions/status?topics=1", { headers: headers(event) });
    },
    list(event: Event, sessionId: unknown) {
      if (typeof sessionId !== "string" || !sessionId)
        return { available: false, reason: "invalid session id" };
      return request("/v1/openai/recorded-topics?sessionId=" + encodeURIComponent(sessionId), {
        headers: headers(event),
      });
    },
    offerHeaders(event: Event, pointerId: unknown) {
      return pointerId === undefined ? {} : headers(event);
    },
  };
}
