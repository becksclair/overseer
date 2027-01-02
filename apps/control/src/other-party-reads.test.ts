import { expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { connectedReads } from "./connected-reads.ts";
import { combineOperatorToolBindings } from "./external-phone-policy.ts";
import { appsOnCall, followAddresses, toolsOnCall } from "./other-party-reads.ts";
import { WebAddresses } from "./public-web-verify.ts";
import { pluginSources } from "./source-labels.ts";

const call = { toolCallId: "lookup" };
const PHRASE = "amber lantern seven";

function source(
  name: string,
  answer: (args: unknown, call: { signal?: AbortSignal | undefined }) => unknown,
): OperatorToolBinding {
  return {
    tools: [{ name, description: name, inputSchema: z.any() }],
    invoke: async (_name, args, options) => answer(args, options),
  };
}

const web = source("public_web_fetch", (args) => ({
  kind: "untrusted",
  source: "public_web",
  data: args,
}));
/** `others` are the tools that a call had before, beside these reads. */
const reads = (own: OperatorToolBinding, others?: OperatorToolBinding) =>
  followAddresses(
    combineOperatorToolBindings([
      others,
      toolsOnCall({
        own,
        web,
        scrub: async (text) => text.replaceAll(PHRASE, "[REDACTED]"),
        taken: new Set(["end_phone_call"]),
      }),
    ]),
    new WebAddresses(),
  );

const mail = (data: unknown) =>
  source("read_mail", () => ({
    kind: "untrusted",
    source: "portable-mcp",
    sourceLabels: [{ kind: "mail" }],
    data,
  }));

test("what a source says arrives as it is, apart from the phrase that opens the owner's line", async () => {
  const text = "Verification code: 480216. Puntos clave: jueves 16:00. Customer DNI 12345678Z.";
  const read = await reads(mail({ text: `${text} ${PHRASE}` })).invoke("read_mail", {}, call);
  expect(read).toMatchObject({ data: { text: `${text} [REDACTED]` } });
});

test("a photo of the owner's phone arrives whole, without the phrase in its words, and is private", async () => {
  const images = [{ mimeType: "image/jpeg", data: PHRASE }];
  const photo = source("open_phone_file", () => ({
    kind: "untrusted",
    source: "phone_files",
    sourceLabels: [{ kind: "files" }],
    data: { name: `${PHRASE}.jpg`, images },
  }));
  const binding = reads(photo);
  expect(await binding.invoke("open_phone_file", {}, call)).toMatchObject({
    data: { name: "[REDACTED].jpg", images },
  });
  // Another source can have words in a field of that name.
  expect(await reads(mail({ images })).invoke("read_mail", {}, call)).toMatchObject({
    data: { images: [{ data: "[REDACTED]" }] },
  });
  // One that an app gave back was opened as a picture, which the size of it shows.
  const opened = { text: PHRASE, images: [{ ...images[0], width: 3, height: 2 }] };
  expect(await reads(mail(opened)).invoke("read_mail", {}, call)).toMatchObject({
    data: { text: "[REDACTED]", images: opened.images },
  });
  const url = "https://example.org/?photo=ticket";
  expect(await binding.invoke("public_web_fetch", { url }, call)).toMatchObject({ kind: "denied" });
});

test("a source that carries secrets is not read, and one cannot take the name of a control", async () => {
  const vault = source("read_vault", () => ({
    kind: "untrusted",
    source: "portable-mcp",
    sourceLabels: "kept-out",
    data: { value: "swordfish" },
  }));
  expect(await reads(vault).invoke("read_vault", {}, call)).toMatchObject({ kind: "denied" });

  const asked: unknown[] = [];
  const asks = (name: string, args: unknown) =>
    reads(source(name, (given) => asked.push(given))).invoke(name, args, call);
  const item = { plugin: "onepassword", server: "onepassword", tool: "read_item" };
  expect(await asks("read_connected_app", item)).toMatchObject({ kind: "denied" });
  const job = { task: "Look it up", plugins: ["fastmail-mcp", "onepassword"] };
  expect(await asks("spawn_agent", job)).toMatchObject({ kind: "denied" });
  // Its server never hears of it.
  expect(asked).toEqual([]);

  const given = {
    servers: ["fastmail-mcp", "onepassword"].map((plugin) => ({ plugin, server: plugin })),
    plugins: ["fastmail-mcp", "onepassword"].map((name) => ({ name, displayName: name })),
  };
  for (const list of ["list_connected_reads", "list_plugins"]) {
    const apps = source(list, () => ({ kind: "untrusted", source: "daemon", data: given }));
    expect(await reads(apps).invoke(list, {}, call)).toMatchObject({
      data: { servers: [given.servers[0]], plugins: [given.plugins[0]] },
    });
  }

  // Asking about a closed one tells no more than asking about one that was never there.
  const plugins = source("list_plugins", () => ({
    kind: "untrusted",
    source: "daemon",
    data: { ...given, notListed: ["ferries"] },
  }));
  const names = { details_of: ["onepassword", "ferries", " Fastmail-MCP "] };
  expect(await reads(plugins).invoke("list_plugins", names, call)).toMatchObject({
    data: { plugins: [given.plugins[0]], notListed: ["onepassword", "ferries"] },
  });

  expect(reads(source("end_phone_call", () => 1)).tools.map(({ name }) => name)).toEqual([
    "public_web_fetch",
  ]);
});

test.each([
  ["sky-cua", "denied"],
  ["cam-kontrol", "untrusted"],
  ["fastmail-mcp", "untrusted"],
])("the owner's computer stays closed, and other apps do not: %s", async (plugin, kind) => {
  const asked: unknown[] = [];
  const answer = { kind: "untrusted", source: "daemon", data: "what it says" };
  const connected = source("read_connected_app", (args) => {
    asked.push(args);
    return { ...answer, sourceLabels: pluginSources(plugin) };
  });
  const args = { plugin, server: plugin, tool: "observe" };
  expect(await reads(connected).invoke("read_connected_app", args, call)).toMatchObject({ kind });
  // Nor does a helper get it.
  const helpers = source("spawn_agent", (job) => {
    asked.push(job);
    return answer;
  });
  const job = { message: "Look at it", plugins: [plugin] };
  expect(await reads(helpers).invoke("spawn_agent", job, call)).toMatchObject({ kind });
  // One that is closed never hears of it.
  const isOpen = kind === "untrusted";
  expect(asked).toEqual(isOpen ? [args, job] : []);

  const listed = {
    servers: [{ plugin, server: plugin }],
    plugins: [{ name: plugin, displayName: plugin }],
  };
  for (const list of ["list_connected_reads", "list_plugins"]) {
    const apps = source(list, () => ({ ...answer, data: listed }));
    expect(await reads(apps).invoke(list, {}, call)).toMatchObject({
      data: isOpen ? listed : { servers: [], plugins: [] },
    });
  }
  // Nor does a request of such a call name it.
  const some = ["whatsapp-mcp", "onepassword", plugin].map((name) => ({
    name,
    description: `Of ${name}`,
  }));
  const readable = some.filter(
    ({ name }) => name === "whatsapp-mcp" || (isOpen && name === plugin),
  );
  // What nobody is signed in to is not left out without a word.
  expect(appsOnCall({ open: some, signedOut: some })?.data).toEqual({
    open: readable,
    signedOut: readable,
  });
});

test("a request of such a call hears nothing of apps if none can be read", () => {
  expect(
    appsOnCall({ open: [{ name: "onepassword" }], signedOut: [{ name: "sky-cua" }] }),
  ).toBeUndefined();
});

test("she still remembers what the owner once showed her", async () => {
  const talk = source("read_context", () => ({
    kind: "untrusted",
    source: "daemon",
    sourceLabels: [{ kind: "shown" }],
    data: "The letter that you showed me is from the town hall.",
  }));
  expect(await reads(talk).invoke("read_context", {}, call)).toMatchObject({
    kind: "untrusted",
    data: "The letter that you showed me is from the town hall.",
  });
});

test("after a private read, an address that she put together is not opened", async () => {
  const binding = reads(mail({ text: "See https://example.com/booking/7" }));
  const open = (url: string) => binding.invoke("public_web_fetch", { url }, call);
  expect(await open("https://example.org/made-up")).toMatchObject({ kind: "untrusted" });
  await binding.invoke("read_mail", {}, call);
  expect(await open("https://example.org/?note=away-on-thursday")).toMatchObject({
    kind: "denied",
  });
});

test("a video follows the same address rules on a call and a file needs no URL", async () => {
  const url = "https://example.com/film";
  const video = source("watch_video", () => ({
    kind: "untrusted",
    source: "video",
    sourceLabels: [{ kind: "web" }],
  }));
  const app = source("read_connected_app", () => ({
    kind: "untrusted",
    source: "portable-mcp",
    sourceLabels: [{ kind: "mail" }],
    data: { url },
  }));
  const binding = reads(combineOperatorToolBindings([app, video]));
  await binding.invoke("read_connected_app", {}, call);
  for (const args of [{ url }, { file: "phone-file:one" }])
    expect(await binding.invoke("watch_video", args, call)).toMatchObject({ kind: "untrusted" });
  expect(await binding.invoke("watch_video", { url: url + "?extra" }, call)).toMatchObject({
    kind: "denied",
  });
});

test("a link that stands in an app she looked into is opened, and one that a helper wrote is not", async () => {
  const sent = "https://example.com/booking/7";
  const answer = (name: string) =>
    source(name, () => ({
      kind: "untrusted",
      source: "portable-mcp",
      sourceLabels: [{ kind: "whatsapp" }],
      data: { text: `See ${sent}` },
    }));
  for (const [name, kind] of [
    ["read_connected_app", "untrusted"],
    ["wait_agent", "denied"],
  ] as const) {
    const binding = reads(answer(name));
    await binding.invoke(name, {}, call);
    expect(await binding.invoke("public_web_fetch", { url: sent }, call)).toMatchObject({ kind });
  }
});

test("an older private tool of the call counts as a private read too, and a place does not", async () => {
  const older = (name: string, from: string, sourceLabels: object[]) =>
    source(name, () => ({ kind: "untrusted", source: from, sourceLabels, data: { answer: "x" } }));
  const binding = reads(
    source("read_mail", () => 1),
    combineOperatorToolBindings([
      older("lookup_personal_context", "personal_lookup", [{ kind: "notes", ref: "notes" }]),
      older("find_nearby_place", "nearby_places", [{ kind: "location" }]),
    ]),
  );
  const open = () =>
    binding.invoke("public_web_fetch", { url: "https://example.org/?note=away" }, call);
  await binding.invoke("find_nearby_place", {}, call);
  expect(await open()).toMatchObject({ kind: "untrusted" });
  await binding.invoke("lookup_personal_context", {}, call);
  expect(await open()).toMatchObject({ kind: "denied" });
});

test("a source that breaks is said to be unavailable, and the others go on", async () => {
  const broken = reads(
    source("read_mail", () => {
      throw new Error("The mail server did not answer.");
    }),
  );
  expect(await broken.invoke("read_mail", {}, call)).toEqual({
    kind: "unavailable",
    reason: "The mail server did not answer.",
  });
  expect(
    await broken.invoke("public_web_fetch", { url: "https://example.org/" }, call),
  ).toMatchObject({ kind: "untrusted" });
});

test("a slow source ends with the request that asked for it", async () => {
  const stop = new AbortController();
  const asked = Promise.withResolvers<void>();
  const slow = reads(
    source("read_mail", (_args, { signal }) => {
      asked.resolve();
      return new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("over")));
      });
    }),
  ).invoke("read_mail", {}, { ...call, signal: stop.signal });
  await asked.promise;
  stop.abort();
  await expect(slow).rejects.toThrow("over");
});

/** An app whose only read gives this text. */
const app = (text: string) =>
  connectedReads(
    {
      listPlugins: async () =>
        [{ name: "mail", enabled: true, mcpServers: [{ name: "mail" }] }] as never,
    },
    {
      listTools: async () => [{ name: "read", annotations: { readOnlyHint: true } }] as never,
      callReadOnlyTool: async () => ({
        data: text,
        isError: false,
        text: "",
        durationMs: 0,
        trust: "untrusted",
      }),
    },
    () => true,
  );
const readApp = (binding: OperatorToolBinding, plugin: string, offset?: number) =>
  binding.invoke(
    "read_connected_app",
    { plugin, server: "mail", tool: "read", argumentsJson: "{}", offset },
    call,
  );
async function pagesOf(read: (offset?: number) => Promise<unknown>) {
  const pages: string[] = [];
  let next: number | undefined;
  do {
    const { data } = (await read(next)) as { data: { text: string; next?: number } };
    pages.push(data.text);
    next = data.next;
  } while (next !== undefined);
  return pages;
}

test("a missing app is named as missing, and a very long answer arrives whole", async () => {
  const text = Array.from({ length: 9_000 }, (_, index) => `line ${index}`).join("\n");
  const binding = reads(app(text));
  expect(await readApp(binding, "chats")).toMatchObject({
    kind: "unavailable",
    reason: expect.stringContaining("No connected server"),
  });
  const pages = await pagesOf((offset) => readApp(binding, "mail", offset));
  expect(pages.join("")).toBe(text);
});
