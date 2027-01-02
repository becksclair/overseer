import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  collectiveSettings,
  type CollectiveFetch,
} from "../apps/control/src/hindsight-collective.ts";
import { seedTestMemory } from "./seed-test-memory.ts";
import { checkClaims } from "./check-claim-memory.ts";

const environment = {
  OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://synthetic.invalid",
  OVERSEER_HINDSIGHT_DEV_BANK_ID: "synthetic",
  OVERSEER_HINDSIGHT_DEV_PEER_ID: "kate-dev",
  OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: "synthetic-read",
  OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "synthetic-write",
  OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
};
type Record = { text: string; [field: string]: unknown };

/** A service that keeps every record as it is, and derives what `derive` makes of one. */
function service(derive: (record: Record) => string[] = () => [], card?: string) {
  const memories: string[] = [];
  const operation_id = crypto.randomUUID();
  const shared = { bank_id: "synthetic", operation_id };
  const transport: CollectiveFetch = async (url, init) => {
    const token = new Headers(init.headers).get("authorization");
    const path = url.slice("https://synthetic.invalid/ext/overseer/v1/".length);
    if (path === "identity")
      return Response.json({
        ...shared,
        peer_id: "kate-dev",
        role: token === "Bearer synthetic-read" ? "companion" : "capture",
        scope: "development",
        private_only: true,
      });
    if (path === "retain") {
      const { items } = JSON.parse(String(init.body));
      for (const { metadata } of items) {
        const record: Record = JSON.parse(metadata.record);
        const { text, ...rest } = record;
        memories.push(
          `SOURCE PROVENANCE\n${JSON.stringify(rest)}\nByline.\nORIGINAL CONTENT\n${text}`,
          ...derive(record),
        );
      }
      const document_ids = items.map((item: { document_id: string }) => item.document_id);
      return Response.json({ ...shared, document_ids }, { status: 202 });
    }
    if (path.startsWith("receipts/"))
      return Response.json({ ...shared, status: "completed", terminal: true });
    if (path === "context/bex")
      return card === undefined ? new Response(null, { status: 403 }) : new Response(card);
    const domain = "private:kate-dev";
    return Response.json({
      ...shared,
      viewer: "kate-dev",
      domains: [domain],
      items: memories.map((text) => ({ text, domain, owner: "kate-dev" })),
    });
  };
  const check = (save: boolean) =>
    checkClaims(collectiveSettings(environment, "development")!, { id: "run1", save, transport });
  return { check, memories, transport };
}
const failed = (findings: Awaited<ReturnType<typeof checkClaims>>) =>
  findings.filter(({ ok }) => ok === false).map(({ check }) => check);

test("a service that keeps the line passes, and a later run only reads", async () => {
  const { check, memories } = service(undefined, "Ownhavenrun1");
  const findings = await check(true);
  expect(failed(findings)).toEqual([]);
  expect(findings.at(-1)).toMatchObject({ check: "the owner card has no claim", ok: true });
  const saved = memories.length;
  expect(failed(await check(false))).toEqual([]);
  expect(memories).toHaveLength(saved);
});

test("a piece of a claim without its label, or a claim on the card, is reported", async () => {
  const findings = await service(
    ({ text }) => (text.includes("Clubhaven") ? [text.slice(-40)] : []),
    '{"text":"Sings in Choirhavenrun1"}',
  ).check(true);
  expect(failed(findings)).toEqual([
    "every piece of a short claim has its label",
    "the owner card has no claim",
  ]);
  // A development grant may not read the card. That is no success.
  const unread = (await service().check(true)).at(-1)!;
  expect([unread.ok, unread.detail]).toEqual([undefined, expect.stringContaining("403")]);
});

test("what the service made of a claim is left to a person", async () => {
  const derived = ["Bex lives in Clubhavenrun1", "The club claims that bex lives in Clubhavenrun1"];
  const findings = await service(({ text }) => (text.includes("Clubhaven") ? derived : [])).check(
    true,
  );
  expect(failed(findings)).toEqual([]);
  const { ok, detail } = findings.find(({ check }) => check.endsWith("made of a short claim"))!;
  expect(ok).toBeUndefined();
  for (const text of derived) expect(detail).toContain(text);
});

test("it does nothing without a bank", async () => {
  const { OVERSEER_HINDSIGHT_DEV_BANK_ID: _, ...incomplete } = environment;
  for (const env of [{}, incomplete]) {
    const run = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "check-claim-memory.ts")],
      { env: { PATH: "/usr/bin:/bin", ...env } },
    );
    expect(run.exitCode).toBe(2);
    expect(String(run.stderr)).toContain("Nothing was sent.");
    expect(String(run.stdout)).toBe("");
  }
});

test("a scripted check refuses production before contacting the service", async () => {
  const dev = collectiveSettings(environment, "development")!;
  for (const wrong of [{ profile: "production" as const }, { peer: "kate" }]) {
    let attempts = 0;
    await expect(
      checkClaims(
        { ...dev, ...wrong },
        {
          id: "fixture",
          save: true,
          transport: async () => {
            attempts++;
            throw Error("transport");
          },
        },
      ),
    ).rejects.toThrow("kate-dev");
    expect(attempts).toBe(0);
  }
});

test("a setup uses only development grants and requires their confirmed identity before writing", async () => {
  const { memories, transport } = service();
  const production = Object.fromEntries(
    Object.entries(environment).map(([k, v]) => [k.replace("_DEV_", "_PRODUCTION_"), v + "-prod"]),
  );
  await expect(seedTestMemory(production, "Kate", "user", "Invented", transport)).rejects.toThrow(
    "kate-dev",
  );
  const wrong: CollectiveFetch = async (url, init) =>
    url.endsWith("/identity")
      ? Response.json({
          role: "capture",
          peer_id: "kate",
          scope: "production",
          bank_id: "synthetic",
          private_only: true,
        })
      : transport(url, init);
  await expect(seedTestMemory(environment, "Kate", "user", "Invented", wrong)).rejects.toThrow();
  expect(memories).toEqual([]);
  await seedTestMemory({ ...production, ...environment }, "Marta", "user", "Invented", transport);
  expect(memories).toHaveLength(1);
  expect(memories[0]).toContain("Bex told Marta: Invented");
  expect(memories[0]).toContain('"owner":"kate-dev"');
});
