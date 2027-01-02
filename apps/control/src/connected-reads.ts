import type { CachedMcpTool } from "./plugin-state-store.ts";
import { createHash } from "node:crypto";
import { setTimeout as sleepFor } from "node:timers/promises";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { BrainSubagentCoordinator } from "./brain-subagents.ts";
import type { PortableMcpPool } from "./portable-mcp-pool.ts";
import { PortableMcpAuthRequiredError } from "./portable-mcp-oauth.ts";
import { PortableMcpError } from "./portable-mcp-target.ts";
import { pluginSources } from "./source-labels.ts";

export const LIST_CONNECTED_READS = "list_connected_reads";
const list = {
  name: LIST_CONNECTED_READS,
  description:
    "List connected apps and servers with what each is for. Give a plugin name to see its read tools and their argument schemas, including calendars, messages, mail, maps or files. When the owner speaks of a text, it can be an SMS or a WhatsApp message, more often WhatsApp. If one of the two cannot be read, say so rather than that there is none.",
  inputSchema: z.strictObject({ plugin: z.string().min(1).optional() }),
  validateRawArguments: true,
} as const;
export const READ_CONNECTED_APP = "read_connected_app";
const read = {
  name: READ_CONNECTED_APP,
  description:
    "Read a connected app using a plugin, server, tool and JSON arguments from list_connected_reads. Use '{}' for no arguments. Several reads, also of different apps, can run side by side in one step. All their answers come together with the slowest, so leave one that says it takes long for a step of its own. Repeat with next as offset for more results. You see a picture that the app gives back, such as one somebody sent in a chat. For video or animated GIF attachments, give the same read arguments to watch_video instead. If something is about to arrive, such as a code by message, repeat the same read with answerVersion of your last answer as waitForOther, also when that answer is from an earlier request: it comes back as soon as the answer is another one, or after half a minute with what is there.",
  inputSchema: z.strictObject({
    plugin: z.string().min(1),
    server: z.string(),
    tool: z.string(),
    argumentsJson: z.string(),
    offset: z.int().nonnegative().optional(),
    waitForOther: z.string().min(1).optional(),
  }),
  validateRawArguments: true,
} as const;

/** How often an app is asked again for something that is about to arrive. */
const LOOKS = 15;
const BETWEEN_LOOKS_MS = 2_000;

/** Stands for a whole answer, so that a later request can still tell whether it is another one. */
const versionOf = (data: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(data) ?? "")
    .digest("base64url")
    .slice(0, 12);

// Keep the app’s ranking. A single oversized item or free text can still be read in pieces.
const pageSize = 16_384;
function page(data: unknown, offset = 0): unknown {
  const whole = typeof data === "string" ? data : JSON.stringify(data);
  if (whole.length <= pageSize) return data;
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === "object") return page(parsed, offset);
    } catch {
      /* A text result is paged below. */
    }
  }
  const more = (end: number, total: number) => ({
    offset,
    remaining: Math.max(0, total - end),
    ...(end < total && { next: end, continue: "Repeat the same read with next as offset." }),
  });
  const object = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const field = Object.keys(object).find(
    (key) =>
      Array.isArray(Reflect.get(object, key)) &&
      whole.length - JSON.stringify(Reflect.get(object, key)).length < pageSize / 2,
  );
  const items = field ? Reflect.get(object, field) : data;
  if (Array.isArray(items)) {
    const sizes = items.map((item) => JSON.stringify(item).length + 1);
    if (sizes.every((size) => size <= pageSize)) {
      let end = offset;
      let room = pageSize;
      while (end < sizes.length && sizes[end]! <= room) room -= sizes[end++]!;
      const shown = items.slice(offset, end);
      return {
        result: field ? { ...object, [field]: shown } : shown,
        unit: "items",
        ...more(end, items.length),
      };
    }
  }
  let end = Math.min(whole.length, offset + pageSize);
  if (end < whole.length && /[\uD800-\uDBFF]/u.test(whole[end - 1]!)) end--;
  return { text: whole.slice(offset, end), unit: "characters", ...more(end, whole.length) };
}

export const connectedToolKind = ({ annotations, sendsMessage }: CachedMcpTool) => {
  if (annotations?.destructiveHint || sendsMessage) return "change";
  if (annotations?.readOnlyHint === undefined) return "unmarked";
  return annotations.readOnlyHint ? "read" : "change";
};

export const connectedReadFailure = (error: unknown) =>
  error instanceof PortableMcpAuthRequiredError
    ? "The app needs sign-in."
    : error instanceof PortableMcpError
      ? error.message
      : "The app server could not be reached.";

/** Use the same installed servers and read-only dispatch as the daemon's background lookups.
 * Descriptions and schemas from a server stay inside an outside result, like the records themselves. */
export function connectedReads(
  apps: Pick<BrainSubagentCoordinator, "listPlugins">,
  pool: Pick<PortableMcpPool, "listTools" | "callReadOnlyTool">,
  current: () => boolean,
  sleep: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) =>
    sleepFor(ms, undefined, { signal }),
): OperatorToolBinding {
  const unavailable = { kind: "unavailable", reason: "The app read has ended." };
  return {
    tools: [list, read],
    async invoke(name, args, { signal }) {
      const active = () => !signal?.aborted && current();
      const query = name === list.name && list.inputSchema.safeParse(args).data;
      const request = name === read.name && read.inputSchema.safeParse(args).data;
      if (!query && !request) return { kind: "denied", reason: "Invalid app read." };
      const plugin = request ? request.plugin : query && query.plugin;
      const result = (data: unknown) => ({
        kind: "untrusted",
        source: "portable-mcp",
        sourceLabels: plugin ? pluginSources(plugin) : [],
        data,
      });
      try {
        const appsNow = await apps.listPlugins(undefined, undefined, { includeDisabled: false });
        const servers = appsNow.flatMap((app) =>
          app.enabled && (!plugin || plugin === app.name)
            ? app.mcpServers.map(({ name: server }) => ({ plugin: app.name, server }))
            : [],
        );
        if (!active()) return unavailable;
        if (!plugin) {
          const described = servers.map((id) => {
            const { displayName, description } = appsNow.find((app) => app.name === id.plugin)!;
            return { ...id, name: displayName, description };
          });
          return { kind: "untrusted", source: "daemon", data: { servers: described } };
        }
        if (!servers.length)
          return {
            kind: "unavailable",
            reason:
              "No connected server for that plugin. Call list_connected_reads without a plugin for the installed names.",
          };
        const catalog = async (id: (typeof servers)[number]) => {
          const all = await pool.listTools(id, { signal, background: "cancel" });
          const namesOf = (kind: ReturnType<typeof connectedToolKind>) =>
            all.filter((tool) => connectedToolKind(tool) === kind).map((tool) => tool.name);
          return {
            tools: all
              .filter((tool) => connectedToolKind(tool) === "read")
              .map(({ name: tool, description, inputSchema }) => ({
                name: tool,
                description,
                inputSchema,
              })),
            unmarked: namesOf("unmarked"),
            changes: namesOf("change"),
          };
        };
        if (!request) {
          const listings = await Promise.all(
            servers.map(async (id) => {
              try {
                const { tools, unmarked, changes } = await catalog(id);
                return {
                  ...id,
                  tools,
                  ...(unmarked.length && {
                    unmarked,
                    reason:
                      "The server has not marked these tools read-only. These require a plugin worker, if this turn allows delegation.",
                  }),
                  ...(changes.length && {
                    changes,
                    aboutChanges:
                      "These change something or send a message. They require a plugin worker, if this turn allows delegation. What no tool in this list does, such as changing an entry once it is saved, cannot be done in this app.",
                  }),
                };
              } catch (error) {
                return { ...id, unavailable: true, reason: connectedReadFailure(error) };
              }
            }),
          );
          return result({ servers: listings });
        }
        const id = servers.find(({ server }) => server === request.server);
        if (!id)
          return {
            kind: "unavailable",
            reason: `"${request.plugin}" has no server "${request.server}". It has: ${servers.map(({ server }) => server).join(", ")}.`,
          };
        const { tools, unmarked, changes } = await catalog(id);
        if (!tools.some((tool) => tool.name === request.tool)) {
          const isOther = unmarked.includes(request.tool) || changes.includes(request.tool);
          return {
            kind: "unavailable",
            reason: `${
              isOther
                ? `"${request.tool}" is not marked as only reading, so it takes a plugin worker.`
                : `"${request.server}" has no tool "${request.tool}".`
            } What you can read with here: ${tools.map((tool) => tool.name).join(", ") || "nothing"}.`,
          };
        }
        let input: unknown;
        try {
          input = JSON.parse(request.argumentsJson);
        } catch {
          return { kind: "denied", reason: "argumentsJson must contain valid JSON." };
        }
        if (!active()) return unavailable;
        const ask = () =>
          pool.callReadOnlyTool(id, request.tool, input, {
            signal,
            authorize: active,
            includeResources: true,
            includeImages: true,
          });
        let answer = await ask();
        const isSame = () => !answer.isError && versionOf(answer.data) === request.waitForOther;
        for (let look = 1; look < LOOKS && isSame() && active(); look++) {
          await sleep(BETWEEN_LOOKS_MS, signal);
          if (active()) answer = await ask();
        }
        if (!active()) return unavailable;
        if (answer.isError)
          return result({
            error: page(answer.data || answer.text || "The app refused this read.", request.offset),
          });
        const shown = page(answer.data, request.offset);
        const { images } = answer;
        const isPlain = shown && typeof shown === "object" && !Array.isArray(shown);
        return result({
          // Only what was opened here can be shown as a picture, and an answer can name a field so itself.
          ...(isPlain && !("images" in shown) ? shown : { result: shown }),
          // They came with the first part.
          ...(images && !request.offset && { images }),
          answerVersion: versionOf(answer.data),
        });
      } catch (error) {
        return active() ? result({ error: connectedReadFailure(error) }) : unavailable;
      }
    },
  };
}
