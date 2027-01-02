import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";

export type BrowseCall = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export type Browse = {
  session: <T>(
    signal: AbortSignal,
    work: (call: BrowseCall, browser: string) => Promise<T>,
  ) => Promise<T>;
};

/** A browser that restores many tabs can take this long until its extension connects. */
const CONNECT_MS = 30_000;
const CONNECT_POLL_MS = 500;

/**
 * The shared relay keeps tabs between calls. A short-lived client owns no profile or credentials.
 * `open` starts the owner's browser when the chosen one isn't connected.
 */
export function localBrowse(env = process.env, open?: () => Promise<boolean>): Browse | undefined {
  const openBrowser = open && shared(open);
  const selected = env.OVERSEER_BROWSE_ID?.trim();
  const command = env.OVERSEER_BROWSE_BINARY || "browse";
  if (!Bun.which(command, { PATH: env.PATH ?? "" })) return;
  const home = env.OVERSEER_BROWSE_HOME || env.HOME;
  if (!home || !isAbsolute(home)) return;
  // The client's HOME selects all four XDG roots. OPENCODE_BROWSER_HOME would instead
  // collapse them into one, the layout of an isolated test relay.
  const child = { HOME: home, PATH: env.PATH ?? "" };

  return {
    async session(signal, work) {
      signal.throwIfAborted();
      const browser =
        selected ||
        onlyPairing(
          (await promisify(execFile)(command, ["pair", "--list"], { env: child, signal })).stdout,
        );
      if (!browser) throw new Error("Choose a paired browser with OVERSEER_BROWSE_ID");
      const client = new Client({ name: "overseer", version: "1" });
      const transport = new StdioClientTransport({
        command,
        env: child,
        args: ["mcp", "--tools", "plain"],
        stderr: "ignore",
      });
      try {
        await client.connect(transport, { signal });
        const call: BrowseCall = async (name, args) => {
          signal.throwIfAborted();
          const result = await client.callTool({ name, arguments: args }, undefined, { signal });

          const text = z
            .array(z.object({ type: z.string(), text: z.string().optional() }))
            .parse(result.content)
            .find((part) => part.type === "text")?.text;
          if (result.isError) throw new Error(text ?? "Browse did not complete the action");
          if (name !== "snapshot" && result.structuredContent) return result.structuredContent;
          if (text === undefined) throw new Error("No Browse reply");
          return name === "snapshot" ? text : JSON.parse(text);
        };
        if (openBrowser) await connected(call, browser, openBrowser, signal);
        return await work(call, browser);
      } finally {
        await client.close();
      }
    },
  };
}

/** Pairings include closed browsers. One connected browser alone cannot choose the profile. */
export function onlyPairing(list: string) {
  const entries = list.split(/\r?\n/u).filter((line) => line && !line.startsWith(" "));
  if (entries.length !== 1 || !entries[0] || entries[0].startsWith("(")) return;
  const id = entries[0].split("  ")[0];
  return id && !id.includes(" ") ? id : undefined;
}

const status = z.object({
  extension: z.object({
    protocolCompatible: z.literal(true).nullish(),
    browsers: z.array(z.object({ id: z.string(), connected: z.boolean() })),
  }),
  tabs: z.array(
    z.object({
      id: z.string().nullish(),
      tab: z.number().int().optional(),
      group: z.string().nullish(),
      browser: z.string(),
      lent: z.boolean().optional(),
      url: z.string().nullish(),
    }),
  ),
});

/** Joins a call that is still running. The desktop service refuses a second launch meanwhile. */
export function shared<T>(work: () => Promise<T>) {
  let running: Promise<T> | undefined;
  return () =>
    (running ??= work().finally(() => {
      running = undefined;
    }));
}

/** Opens the browser once if it isn't connected, and gives its extension time to report back. */
export async function connected(
  call: BrowseCall,
  browser: string,
  open: () => Promise<boolean>,
  signal: AbortSignal,
  { waitMs = CONNECT_MS, pollMs = CONNECT_POLL_MS } = {},
) {
  const isConnected = async () => hasBrowser(status.parse(await call("status", {})), browser);
  if (await isConnected()) return;

  // The launch goes on without this caller, since others may be waiting for it too.
  let until = Infinity;
  void open().then(
    (isOpen) => (until = isOpen ? Date.now() + waitMs : 0),
    () => (until = 0),
  );
  do await sleep(pollMs, undefined, { signal });
  while (!(await isConnected()) && Date.now() < until);
}

const hasBrowser = ({ extension }: z.infer<typeof status>, browser: string) =>
  extension.browsers.some((row) => row.id === browser && row.connected);

/** Neither the default browser nor the titles and contents of other tabs go to the model. */
export async function inspectBrowse(call: BrowseCall, browser: string) {
  const now = status.parse(await call("status", {}));
  if (!hasBrowser(now, browser)) throw new Error("The selected browser isn't connected");
  return now.tabs.filter((row) => row.browser === browser && !row.lent);
}

export async function browserReady(browse: Browse | undefined, signal: AbortSignal) {
  if (!browse) return false;
  try {
    await browse.session(signal, (call, browser) => inspectBrowse(call, browser));
    return true;
  } catch {
    return false;
  }
}
