import { defineConfig, type Plugin } from "vite";
import { developmentWebSocketSource } from "./src/development-renderer-url";

function desktopHtmlEntries(webSocketSource: string): Plugin {
  return {
    name: "overseer-desktop-html-entries",
    transformIndexHtml: {
      order: "pre",
      handler(html, context) {
        let developmentCsp = html
          .replace("style-src 'self'", "style-src 'self' 'unsafe-inline'")
          .replace("connect-src 'self'", `connect-src 'self' ${webSocketSource}`);
        if (!developmentCsp.includes("connect-src")) {
          developmentCsp = developmentCsp.replace(
            "img-src 'self'",
            `connect-src 'self' ${webSocketSource}; img-src 'self'`,
          );
        }
        if (context.path.endsWith("/bubble.html")) {
          return developmentCsp
            .replace(/\s*<link rel="stylesheet" href="\.\/dist\/bubble-app\.css" \/>/, "")
            .replace("./dist/bubble-app.js", "/src/bubble-app.ts");
        }
        return developmentCsp
          .replace(/\s*<link rel="stylesheet" href="\.\/dist\/desktop-shell\.css" \/>/, "")
          .replace(/\s*<link rel="stylesheet" href="\.\/dist\/desktop-app\.css" \/>/, "")
          .replace("./dist/desktop-shell.js", "/src/desktop-shell.tsx")
          .replace("./dist/desktop-app.js", "/src/desktop-app.ts")
          .replace("./dist/spike-runner.js", "/src/spike-runner.ts");
      },
    },
  };
}

const port = Number(process.env.OVERSEER_DESKTOP_DEV_PORT ?? "5173");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("OVERSEER_DESKTOP_DEV_PORT must be an integer from 1 through 65535");
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    desktopHtmlEntries(
      developmentWebSocketSource(
        process.env.OVERSEER_DESKTOP_DEV_URL ?? `http://127.0.0.1:${port}`,
      ),
    ),
  ],
  server: {
    host: "127.0.0.1",
    port,
    strictPort: true,
  },
});
