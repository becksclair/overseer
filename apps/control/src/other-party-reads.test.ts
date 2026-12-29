import { expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { PhoneCallDirection } from "@overseer/protocol";
import { z } from "zod";
import { connectedReads } from "./connected-reads.ts";
import { readsOnCall } from "./other-party-reads.ts";
import { CODE_LEFT_OUT } from "./secrets-left-out.ts";
import { WebAddresses } from "./public-web-verify.ts";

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

const reads = (own: OperatorToolBinding, callDirection: PhoneCallDirection = "outbound") =>
  readsOnCall({
    own,
    web: source("public_web_fetch", (args) => ({
      kind: "untrusted",
      source: "public_web",
      data: args,
    })),
    addresses: new WebAddresses(),
    callDirection,
    scrub: async (text) => text.replaceAll(PHRASE, "[REDACTED]"),
    taken: new Set(["end_phone_call"]),
  });

const mail = (data: unknown) =>
  source("read_mail", () => ({
    kind: "untrusted",
    source: "portable-mcp",
    sourceLabels: [{ kind: "mail" }],
    data,
  }));

test("a code reaches her on a call that she placed, and the owner's phrase on none", async () => {
  const message = {
    text: `Verification code: 480216. Ticket code 4471920, customer DNI 12345678Z. ${PHRASE}`,
  };
  const placed = JSON.stringify(await reads(mail(message)).invoke("read_mail", {}, call));
  const cameIn = JSON.stringify(
    await reads(mail(message), "inbound").invoke("read_mail", {}, call),
  );
  expect(placed).toContain("480216");
  expect(cameIn).not.toContain("480216");
  expect(cameIn).toContain(CODE_LEFT_OUT);
  for (const seen of [placed, cameIn]) {
    expect(seen).toContain("Ticket code 4471920, customer DNI 12345678Z.");
    expect(seen).not.toContain(PHRASE);
  }
});

test("a source that carries secrets is not read, and one cannot take the name of a control", async () => {
  const vault = source("read_vault", () => ({
    kind: "untrusted",
    source: "portable-mcp",
    sourceLabels: "kept-out",
    data: { value: "swordfish" },
  }));
  expect(await reads(vault).invoke("read_vault", {}, call)).toMatchObject({ kind: "denied" });
  expect(reads(source("end_phone_call", () => 1)).tools.map(({ name }) => name)).toEqual([
    "public_web_fetch",
  ]);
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

test("a missing app is named as missing, and a very long answer arrives whole", async () => {
  const text = Array.from({ length: 9_000 }, (_, index) => `line ${index}`).join("\n");
  const apps = connectedReads(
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
  const binding = reads(apps, "inbound");
  const from = (plugin: string, offset?: number) =>
    binding.invoke(
      "read_connected_app",
      { plugin, server: "mail", tool: "read", argumentsJson: "{}", offset },
      call,
    );
  expect(await from("chats")).toMatchObject({
    kind: "unavailable",
    reason: expect.stringContaining("No connected server"),
  });

  let whole = "";
  let next: number | undefined;
  do {
    const { data } = (await from("mail", next)) as { data: { text: string; next?: number } };
    whole += data.text;
    next = data.next;
  } while (next !== undefined);
  expect(whole).toBe(text);
});
