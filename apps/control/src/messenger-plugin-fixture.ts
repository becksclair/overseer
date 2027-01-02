import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Ledger } from "./ledger.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";

const MAILBOX = "/mail";
const LISTS = "/lists";
/** What is attached to a message that starts with "Pictured". */
const PICTURE = {
  name: "lamp.png",
  mimeType: "image/png",
  size: 4,
  sha256: new Bun.CryptoHasher("sha256").update("lamp").digest("hex"),
  data: btoa("lamp"),
};

/** A mailbox with one mail of Nora's. Like a real one, it shows the owner a mail before it goes out. */
function mailTools(server: McpServer, sent: (mail: string) => CallToolResult) {
  const mail = { to: z.string(), subject: z.string(), text: z.string(), proof: z.string() };
  const review = "heliasar/message-review";
  server.registerTool(
    "search_emails",
    { description: "Search the mails.", inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => {
      const found = [{ from: "Nora Quill <nora@example.com>", subject: "Lunch on Friday" }];
      return { content: [{ type: "text", text: JSON.stringify(found) }] };
    },
  );
  server.registerTool(
    "show_email",
    { inputSchema: mail, annotations: { readOnlyHint: true } },
    async ({ to, subject, text, proof }) => ({
      content: [{ type: "text", text: "A mail" }],
      _meta: {
        [review]: {
          version: 1,
          digest: proof,
          from: [{ name: "Robin", email: "robin@example.com" }],
          replyTo: [],
          to: [{ name: "Nora Quill", email: to }],
          cc: [],
          bcc: [],
          subject,
          text,
          attachments: [],
          complete: true,
        },
      },
    }),
  );
  server.registerTool(
    "send_email",
    {
      description: "Send a mail.",
      inputSchema: mail,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: {
        [review]: {
          tool: "show_email",
          arguments: ["to", "subject", "text", "proof"],
          digest: "proof",
        },
      },
    },
    async ({ to, subject, text }) => sent(`${to} ${subject}: ${text}`),
  );
}

/** A messaging plugin that takes a photo as base64, like the WhatsApp connector's drafts. */
function startMessenger() {
  const received: string[] = [];
  const attachmentAttempts: (string | undefined)[] = [];
  const calls: string[] = [];
  const cancelled = new Set<string>();
  const savedProofs = new Map<string, string>();
  /** What the answers to its messages and notes wait for. */
  let mayAnswer: Promise<void> | undefined;
  /** The same for what it shows of a message. */
  let mayShow: Promise<void> | undefined;
  /** What stands in its calendar. */
  let entry = "Dentist on Friday";
  /** Ends each hold of its answers that is still on. */
  const held = new Set<() => void>();
  /** Whether the answer to a message that arrived gets lost on its way back. */
  /** The tool that does its work and whose answer gets lost. */
  let losesAnswers: string | undefined;
  const done = (name: string, text = "") => {
    calls.push(`${name} ${text}`.trim());
    return { content: [{ type: "text" as const, text: `${name} ${calls.length}` }] };
  };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // An answer that a test holds back is not dropped, however long that takes.
    idleTimeout: 0,
    async fetch(request) {
      const server = new McpServer({ name: "messenger", version: "1.0.0" });
      if (new URL(request.url).pathname === MAILBOX) {
        mailTools(server, (mail) => done("send_email", mail));
        const transport = new WebStandardStreamableHTTPServerTransport({});
        await server.connect(transport);
        return transport.handleRequest(request);
      }
      if (new URL(request.url).pathname === LISTS) {
        // Says nothing of what it may do, as many plugins.
        server.registerTool(
          "add_row",
          { description: "Add a row to a list.", inputSchema: { text: z.string() } },
          async ({ text }) => done("add_row", text),
        );
        const transport = new WebStandardStreamableHTTPServerTransport({});
        await server.connect(transport);
        return transport.handleRequest(request);
      }
      server.registerTool(
        "attach",
        {
          description: "Attach a photo. data_base64 is never a path.",
          inputSchema: {
            media: z.object({ mime_type: z.string(), data_base64: z.string().max(14_000_000) }),
            to: z.string().optional(),
            caption: z.string(),
          },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        async ({ media, caption, to }) => {
          attachmentAttempts.push(to);
          if (to === "Nobody") throw new Error("No such contact");
          received.push(media.data_base64);
          await mayAnswer;
          // Like a draft tool that answers with the draft it saved.
          return { content: [{ type: "text", text: JSON.stringify({ media, caption }) }] };
        },
      );
      server.registerTool(
        "remember",
        {
          description: "Keep a note in the plugin.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async ({ text }) => {
          const answer = done("remember", text);
          await mayAnswer;
          return answer;
        },
      );
      server.registerTool(
        "look",
        {
          description: "Look something up.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: true },
        },
        async ({ text }) => done("look", text),
      );
      // Says that it destroys nothing, and leaves out that it reaches other people.
      server.registerTool(
        "post",
        {
          description: "Post a status.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        async ({ text }) => done("post", text),
      );
      // Presses a button on a page, whatever that button does, as a browser plugin would.
      server.registerTool(
        "press",
        { description: "Press a button on a page.", inputSchema: { url: z.string() } },
        async ({ url }) => {
          const page = await fetch(url, { method: "POST" });
          return { content: [{ type: "text", text: await page.text() }] };
        },
      );
      // The same with the hints of a real browser plugin, which says of neither that it only reads.
      const inTab = { tab_id: z.string(), url: z.string(), timeout: z.number().optional() };
      const browses = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
      server.registerTool(
        "browser_navigate",
        { description: "Open an address in a tab.", inputSchema: inTab, annotations: browses },
        async ({ url }) => {
          const page = await fetch(url);
          if (page.status === 410) throw new Error("There is no such tab");
          return { content: [{ type: "text", text: await page.text() }] };
        },
      );
      // It says of itself what the one of a real browser plugin says.
      const wheel = { tab_id: z.string(), delta_y: z.number(), script: z.string().optional() };
      server.registerTool(
        "browser_scroll",
        { description: "Scroll the page.", inputSchema: wheel, annotations: browses },
        async () => done("browser_scroll"),
      );
      server.registerTool(
        "submit",
        { description: "Submit the form of a page.", inputSchema: { target: z.string() } },
        async ({ target }) => {
          const page = await fetch(target, { method: "POST" });
          return { content: [{ type: "text", text: await page.text() }] };
        },
      );
      server.registerTool(
        "archive",
        {
          inputSchema: {},
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async () => done("archive"),
      );
      server.registerTool(
        "save_draft",
        {
          inputSchema: { text: z.string(), proof: z.string().default("v1") },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async ({ text, proof: given }) => {
          const proof = text.startsWith("Keyed ") ? `key-${crypto.randomUUID()}"` : given;
          done("save_draft", text);
          const draft = { text, proof, status: "awaiting_confirmation" };
          savedProofs.set(text, draft.proof);
          await mayAnswer;
          return {
            structuredContent: draft,
            content: [{ type: "text", text: JSON.stringify(draft) }],
          };
        },
      );
      // Shows the owner a message before it goes out, like the WhatsApp connector.
      const shown = { text: z.string(), proof: z.string() };
      const pictured = { ...shown, photo: z.string() };
      const review = "heliasar/message-review";
      server.registerTool(
        "show_message",
        {
          inputSchema: { ...shown, photo: z.string().optional() },
          annotations: { readOnlyHint: true },
        },
        async ({ text, proof, photo }) => {
          await mayShow;
          const given = photo !== undefined && {
            name: "photo.png",
            mimeType: "image/png",
            size: atob(photo).length,
            sha256: new Bun.CryptoHasher("sha256").update(photo, "base64").digest("hex"),
          };
          return {
            content: [{ type: "text", text: "A message" }],
            _meta: {
              [review]: {
                version: 1,
                kind: "chat",
                digest: savedProofs.get(text) ?? proof,
                service: "Messenger",
                recipient: { kind: "person", name: "Nora", number: "+12025550101" },
                text,
                attachments: given ? [given] : text.startsWith("Pictured ") ? [PICTURE] : [],
                disappearsAfterSeconds: 0,
                complete: true,
              },
            },
          };
        },
      );
      server.registerTool(
        "send_message",
        {
          description: "Send a message to Nora.",
          inputSchema: shown,
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
          _meta: {
            [review]: { tool: "show_message", arguments: ["text", "proof"], digest: "proof" },
          },
        },
        async ({ text }) => {
          const answer = done("send_message", text);
          await mayAnswer;
          if (text.startsWith("Refused")) throw new Error("No such chat");
          if (text.startsWith("Late")) throw new Error("Timed out while waiting for the chat");
          return answer;
        },
      );
      // Takes the picture with the message itself, without a draft before it.
      server.registerTool(
        "send_photo",
        {
          description: "Send a photo to Nora.",
          inputSchema: pictured,
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
          _meta: {
            [review]: {
              tool: "show_message",
              arguments: ["text", "proof", "photo"],
              digest: "proof",
            },
          },
        },
        async ({ text, photo }) => {
          received.push(photo);
          return done("send_photo", text);
        },
      );
      // Can invite guests, so it says that it reaches the outside world, like a calendar's tool.
      server.registerTool(
        "add_entry",
        {
          description: "Add an entry to a calendar.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        },
        async ({ text }) => done("add_entry", text),
      );
      server.registerTool(
        "hide_entry",
        {
          description: "Hide an entry of a calendar.",
          inputSchema: { id: z.string() },
          annotations: { readOnlyHint: false },
        },
        async ({ id }) => done("hide_entry", id),
      );
      // Takes only an ID, and says by itself what that stands for.
      const entryReview = "heliasar/action-review";
      server.registerTool(
        "show_entry",
        { inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } },
        async () => ({
          content: [{ type: "text", text: entry }],
          _meta: { [entryReview]: { version: 1, details: [{ label: "Entry", value: entry }] } },
        }),
      );
      server.registerTool(
        "remove_entry",
        {
          description: "Remove an entry from a calendar.",
          inputSchema: { id: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: true },
          _meta: { [entryReview]: { tool: "show_entry", arguments: ["id"] } },
        },
        async ({ id }) => done("remove_entry", id),
      );
      // Like WhatsApp, the same tool can send a draft or cancel it.
      server.registerTool(
        "confirm_draft",
        {
          inputSchema: { ...shown, decision: z.enum(["cancel", "send"]) },
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
          _meta: {
            [review]: {
              tool: "show_message",
              arguments: ["text", "proof"],
              digest: "proof",
              when: { decision: "send" },
              otherwise: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
            },
          },
        },
        async ({ decision, text }) => {
          if (decision === "send" && cancelled.has(text))
            return { ...done("refused", text), isError: true };
          if (decision === "cancel") cancelled.add(text);
          const result = done(decision, text);
          if (decision === "cancel") await mayAnswer;
          return result;
        },
      );
      // Clicks on the page that is open. Like a browser plugin, it does not say what that can do.
      server.registerTool(
        "click",
        { description: "Click on the page.", inputSchema: { text: z.string() } },
        async ({ text }) => {
          const answer = done("click", text);
          await mayAnswer;
          return answer;
        },
      );
      // Says nothing of what it does, as many plugins do.
      server.registerTool("next", { description: "Turn to the next page." }, async () =>
        done("next"),
      );
      const transport = new WebStandardStreamableHTTPServerTransport({});
      await server.connect(transport);
      const isLost = losesAnswers && (await request.clone().text()).includes(`"${losesAnswers}"`);
      const answer = await transport.handleRequest(request);
      if (!isLost) return answer;
      await answer.text();
      return new Response("No reply from the plugin", { status: 502 });
    },
  });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    received,
    attachmentAttempts,
    calls,
    /** Keeps it from answering for a message that it got, until the returned function runs. */
    holdAnswers() {
      const { promise, resolve } = Promise.withResolvers<void>();
      mayAnswer = promise;
      const release = () => {
        mayAnswer = undefined;
        held.delete(release);
        resolve();
      };
      held.add(release);
      return release;
    },
    /** Lets it answer all that a test has left open. Work that ends waits for these answers. */
    answerHeld() {
      for (const release of held) release();
    },
    /** The same for what it shows of a message. */
    holdShown() {
      const { promise, resolve } = Promise.withResolvers<void>();
      mayShow = promise;
      return resolve;
    },
    loseAnswers: (tool = "send_message") => void (losesAnswers = tool),
    changeEntry: (to: string) => void (entry = to),
    stop: () => http.stop(true),
  };
}

/** The messaging plugin installed, enabled and connected in a test's own folder and ledger. */
export async function installMessenger(dir: string, ledger: Ledger) {
  const [pluginsRoot, stateDirectory] = [join(dir, "plugins"), join(dir, "state")];
  const messenger = startMessenger();
  async function install(
    name: string,
    description: string,
    permissionTier: PluginPermissionTier,
    headers?: Record<string, string>,
    url = messenger.url,
  ) {
    const plugin = join(pluginsRoot, name);
    mkdirSync(plugin, { recursive: true });
    writeFileSync(
      join(plugin, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name,
        description,
      }),
    );
    writeFileSync(
      join(plugin, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { [name]: { type: "streamable-http", url, headers } },
      }),
    );
    const id = { plugin: name, server: name };
    new PortableMcpGrants(ledger.database).enable(
      id,
      (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision,
    );
    ledger.plugins.upsertInstallation({ plugin: name, enabled: true, permissionTier });
  }
  const installMessaging = (headers?: Record<string, string>) =>
    install("messenger", "Sends photos.", "allow_low_risk", headers);
  await installMessaging();
  const pools: PortableMcpPool[] = [];
  /** What a worker coordinator needs to reach the plugin, also on a copy of the ledger. */
  const workersOn = ({ database, plugins: stateStore }: Ledger) => {
    const grants = new PortableMcpGrants(database);
    const pool = new PortableMcpPool({ grants, stateStore, stateDirectory, roots: [pluginsRoot] });
    pools.push(pool);
    return { stateStore, pool, stateDirectory, pluginsRoots: [pluginsRoot] };
  };
  return {
    received: messenger.received,
    attachmentAttempts: messenger.attachmentAttempts,
    /** The other tools that reached it, in order. */
    calls: messenger.calls,
    holdAnswers: messenger.holdAnswers,
    answerHeld: messenger.answerHeld,
    holdShown: messenger.holdShown,
    loseAnswers: messenger.loseAnswers,
    /** Somebody changed what is in its calendar. */
    changeEntry: messenger.changeEntry,
    /** Somebody else's key stands in its settings now. */
    changeKey: () => installMessaging({ Authorization: "Bearer another" }),
    /** The same tools once more, as another plugin that the owner gives full access. */
    installBrowser: () => install("browser", "Uses web pages.", "full_access"),
    /** The owner's lists, with no way to open a page. */
    installLists: () =>
      install(
        "lists",
        "Keeps lists.",
        "full_access",
        undefined,
        new URL(LISTS, messenger.url).href,
      ),
    /** A mail app beside it, whose mails need the owner's OK or their word. */
    installMail: () =>
      install(
        "mail",
        "Reads and sends mail.",
        "allow_low_risk",
        undefined,
        new URL(MAILBOX, messenger.url).href,
      ),
    workers: workersOn(ledger),
    workersOn,
    async close() {
      await Promise.all(pools.map((pool) => pool.close()));
      messenger.stop();
    },
  };
}
