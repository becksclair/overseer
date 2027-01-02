/** The check of the live call sources, against an invented installation. */
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Ledger } from "../apps/control/src/ledger.ts";
import { PERSONAL_REFERENCE_NOTE_PATH } from "../apps/control/src/personal-reference-tool.ts";
import { linuxLedgerPaths } from "../apps/control/src/project-directory.ts";
import { checkCallSources, report } from "./check-call-sources.ts";
import { collective } from "./live-awareness-lab.ts";
import { syntheticConnector } from "./synthetic-connector.ts";

const PRIVATE = "Pottery class on Thursday";

/** Without the files of a ledger's log, which every reader makes. */
async function contentsOf(folder: string) {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(
    (entry) => entry.isFile() && !/-(?:wal|shm)$/u.test(entry.name),
  );
  const read = files.map(async ({ parentPath, name }) => {
    const path = join(parentPath, name);
    return [path, Bun.hash(await readFile(path)).toString()] as const;
  });
  return Object.fromEntries((await Promise.all(read)).toSorted());
}

test("names each source that answers, shows no contents and changes nothing", async () => {
  const home = await mkdtemp(join(tmpdir(), "overseer-live-home-"));
  const memory = await collective(home, [{ text: PRIVATE, domain: "private" }], true, "production");
  const asked: string[] = [];
  const schema = { type: "object" };
  const mail = syntheticConnector(
    "fastmail-mcp",
    "Mail",
    [
      { name: "read_thread", description: "Read.", inputSchema: { ...schema, required: ["id"] } },
      // It needs an argument too, and says so in another way.
      {
        name: "get_attachment",
        description: "Get.",
        inputSchema: { ...schema, oneOf: [{ required: ["id"] }, { required: ["name"] }] },
      },
      { name: "list_mail", description: "List.", inputSchema: schema },
      {
        name: "send_mail",
        description: "Send.",
        inputSchema: schema,
        annotations: { readOnlyHint: false },
      },
    ],
    (tool) => {
      asked.push(tool);
      return { subject: PRIVATE };
    },
  );
  const chats = syntheticConnector(
    "whatsapp-mcp",
    "Chats",
    [{ name: "list_chats", description: "List.", inputSchema: schema, annotations: {} }],
    (tool) => asked.push(tool),
  );
  /** Everything that the daemon asks of the internet. */
  const outside: string[] = [];
  const internet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      outside.push(`${request.method} ${request.headers.get("x-meant-for")}`);
      return new Response(null, { status: 503 });
    },
  });
  const ledgerPath = linuxLedgerPaths(home, {}).installed;
  try {
    for (const app of [mail, chats]) await app.setup(home);
    await mkdir(dirname(ledgerPath), { recursive: true });
    const ledger = new Ledger(ledgerPath);
    const at = "2026-03-01T10:00:00Z";
    for (const plugin of ["fastmail-mcp", "whatsapp-mcp"])
      ledger.database
        .query("INSERT INTO plugin_installations VALUES (?, 1, 'allow_low_risk', NULL, ?, ?)")
        .run(plugin, at, at);
    ledger.database
      .query("INSERT INTO android_devices VALUES ('phone-1', 'Phone', 'x', 'active', ?, NULL)")
      .run(at);
    const event = {
      title: PRIVATE,
      start: at,
      endExclusive: "2026-03-01T11:00:00Z",
      allDay: false,
    };
    ledger.database.query("INSERT INTO phone_readings VALUES ('phone-1', 'calendar', 1, ?, 1)").run(
      JSON.stringify({
        observedAt: at,
        timeZone: "Etc/UTC",
        events: [{ ...event, availability: "busy", responseStatus: "accepted" }],
      }),
    );
    ledger.database
      .query("INSERT INTO phone_text_access VALUES ('phone-1', 1, 'on', 0, ?)")
      .run(at);
    ledger.database
      .query("INSERT INTO phone_texts VALUES (1, 'phone-1', 1, 1, '600', ?, NULL, NULL)")
      .run(PRIVATE);
    ledger.database
      .query("INSERT INTO phone_contacts VALUES ('phone-1', 1, 'off', NULL, NULL, ?)")
      .run(JSON.stringify([{ name: PRIVATE }]));
    ledger.database.exec("INSERT INTO phone_file_access VALUES ('phone-1', 1, 'on', 'on', NULL)");
    ledger.close();
    // An installation can name its vault for errands alone. Calls still read this note from it.
    const vault = join(home, "vault");
    await Bun.write(join(vault, PERSONAL_REFERENCE_NOTE_PATH), `- Mobile: ${PRIVATE}\n`);
    const envFile = join(home, ".overseer/daemon.env");
    const { NODE_EXTRA_CA_CERTS, ...settings } = memory.env;
    const given = {
      ...settings,
      OPENAI_API_KEY: "offline-placeholder",
      OVERSEER_OTHER: "secret-x",
      OVERSEER_PHONE_ERRAND_VAULT_ROOT: vault,
    };
    await writeFile(
      envFile,
      Object.entries(given)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
    const before = await contentsOf(home);

    const result = await checkCallSources({
      envFile,
      home,
      preloads: ["loopback-only-preload.ts"],
      env: {
        NODE_EXTRA_CA_CERTS,
        OVERSEER_TEST_INTERNET_URL: internet.url.origin,
      },
    });
    const row = (source: string) => result.rows.find((entry) => entry.source === source)!;
    for (const direction of ["outbound", "inbound"] as const) {
      for (const source of [
        "fastmail-mcp",
        "read_phone_calendar",
        "read_phone_texts",
        "memory_recall",
        "read_personal_reference",
      ])
        expect(row(source)[direction]).toStartWith("answered, ");
      expect(row("whatsapp-mcp")[direction]).toBe("NO, no tool is marked as a read");
      expect(row("read_phone_location")[direction]).toBe("not there");
      expect(row("read_phone_contacts")[direction]).toEndWith(" s: no phone shares them");
      expect(row("find_phone_files")[direction]).toBe("there, not asked");
      for (const source of ["public_web_search", "public_web_fetch", "find_nearby_place"])
        expect(row(source)[direction]).toStartWith("NO, ");
      expect(row("read_file")[direction]).toBe("there, not asked");
    }
    expect(row("fastmail-mcp").tools).toEqual({
      reads: ["get_attachment", "list_mail", "read_thread"],
      unmarked: [],
      writes: ["send_mail"],
    });
    expect(row("whatsapp-mcp").tools).toEqual({ reads: [], unmarked: ["list_chats"], writes: [] });

    const shown = report(result);
    expect(shown).toContain("\n  unmarked (1): list_chats\n");
    expect(shown).not.toContain(PRIVATE);
    expect(shown).not.toContain("secret-x");
    expect(result.leftOut).toContain("OVERSEER_OTHER");
    expect(await contentsOf(home)).toEqual(before);
    expect(asked).toEqual(["list_mail", "list_mail"]);
    expect(memory.saved()).toEqual([]);
    // A web search is a read, and what else would have asked the model there stayed here.
    expect(outside.filter((request) => request === "POST api.openai.com")).toHaveLength(2);
    expect(shown).toMatch(/not known reads: \d+ POST\n/u);
    for (const request of outside) expect(request).toMatch(/^(?:GET |POST api\.openai\.com$)/u);
  } finally {
    for (const server of [mail, chats, memory, internet]) await server.stop();
    await rm(home, { recursive: true, force: true });
  }
});
