const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function developmentRendererPage(
  page: "renderer.html" | "bubble.html",
  value = process.env.OVERSEER_DESKTOP_DEV_URL,
): string | undefined {
  if (!value) return undefined;
  const base = new URL(value.endsWith("/") ? value : `${value}/`);
  if (base.protocol !== "http:" || !LOOPBACK_HOSTS.has(base.hostname)) {
    throw new Error("OVERSEER_DESKTOP_DEV_URL must be a loopback HTTP URL");
  }
  return new URL(page, base).toString();
}

export function permitsDevelopmentNavigation(target: string, developmentPage?: string): boolean {
  if (!developmentPage) return false;
  try {
    return new URL(target).origin === new URL(developmentPage).origin;
  } catch {
    return false;
  }
}

export function developmentWebSocketSource(value = process.env.OVERSEER_DESKTOP_DEV_URL): string {
  const page = developmentRendererPage("renderer.html", value);
  if (!page) throw new Error("OVERSEER_DESKTOP_DEV_URL is required");
  const url = new URL(page);
  url.protocol = "ws:";
  return url.origin;
}
