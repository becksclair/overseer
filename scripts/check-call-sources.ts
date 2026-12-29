/**
 * Asks each source once on a call with somebody else, with the settings of a real installation, and
 * says which ones answer and how long they take. Run it on the computer of that installation:
 *
 *   bun scripts/check-call-sources.ts --env-file ~/.overseer/daemon.env [--ledger <file>] [--why]
 *
 * It starts the daemon of this checkout in a temporary home and has it ask each source on a call
 * that she placed and on one that came in. No model and no voice is asked, and nobody is called.
 * It prints no contents and no keys. `--why` adds the reasons that a source gave for no answer and
 * where held back requests were to go, and those can name an address or a file.
 *
 * Nothing is written to the installation. Its ledger is only read, for the enabled plugins and the
 * last calendar and location of the phone, and for which phones share texts, contacts and files. Where
 * no daemon runs, that leaves the files of an empty log beside it. No phone is woken, so its files are
 * listed as not asked. Its memory gets nothing to save. `reads-only-preload.ts` lets only known reads
 * out. A sign-in is copied without what renews it, because a renewal here
 * could end the one of the running daemon. If one has run out, use the app there once and try again.
 * A local app server runs as it does there, and what it does by itself is not watched.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { freePort, until } from "../packages/test-support/src/index.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { openToRead } from "../apps/control/src/ledger-log.ts";
import { linuxLedgerPaths } from "../apps/control/src/project-directory.ts";
import { scriptedCall, startLine } from "./scripted-call.ts";

/** What a source on a call needs. The daemon gets no other setting, and hears of none. */
const SETTINGS = new Set([
  "PATH",
  "OPENAI_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "OVERSEER_GOOGLE_PLACES_API_KEY",
  "OVERSEER_FASTMAIL_READ_CONFIG",
  "OVERSEER_GOOGLE_CALENDAR_READ_CONFIG",
  "OVERSEER_GOOGLE_CONTACTS_READ_CONFIG",
  "OVERSEER_GOOGLE_DRIVE_READ_CONFIG",
  "OVERSEER_GOOGLE_GMAIL_READ_CONFIG",
  "OVERSEER_PORTABLE_READ_CONFIG",
  "OVERSEER_PHONE_CALENDAR_CONFIG",
  "OVERSEER_OBSIDIAN_VAULT_ROOT",
  "OVERSEER_OBSIDIAN_DISCOVERY_PATHS",
  "OVERSEER_AMBIENT_VAULT_ROOT",
  "OVERSEER_PHONE_ERRAND_VAULT_ROOT",
  "OVERSEER_HINDSIGHT_PRODUCTION_BASE_URL",
  "OVERSEER_HINDSIGHT_PRODUCTION_PEER_ID",
  "OVERSEER_HINDSIGHT_PRODUCTION_BANK_ID",
  "OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN",
]);
/** One harmless question for each. A tool that is offered and not here is listed as not asked. */
const QUESTIONS: readonly [tool: string, args: Record<string, unknown>][] = [
  ["read_phone_calendar", {}],
  ["calendar_list_upcoming", {}],
  ["memory_recall", { query: "home" }],
  ["read_personal_reference", {}],
  ["read_open_matters", {}],
  ["list_reminders", {}],
  ["list_standing_instructions", {}],
  ["read_errand_lists", {}],
  ["find_files", { folder: "~/" }],
  ["read_phone_location", {}],
  ["read_phone_texts", {}],
  ["read_phone_contacts", {}],
  ["find_nearby_place", { query: "pharmacy", center: { latitude: 48.8566, longitude: 2.3522 } }],
  ["public_web_search", { query: "opening hours of the Louvre" }],
];
/** Asked first, because she opens no address of her own once she has read something private. */
const PAGE = ["public_web_fetch", { url: "https://example.com/" }] as const;
const CONTROLS = new Set([
  "end_phone_call",
  "send_dtmf",
  "escalate_to_owner",
  "match_pending_callback",
  "list_connected_reads",
  "read_connected_app",
]);
const DIRECTIONS = ["outbound", "inbound"] as const;

type Tool = {
  name: string;
  sendsMessage?: boolean;
  inputSchema?: { required?: unknown[]; oneOf?: unknown[]; anyOf?: unknown[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};
export type Row = {
  source: string;
  outbound?: string;
  inbound?: string;
  /** Names of the tools of an app, by what its server says of them. */
  tools?: { reads: string[]; unmarked: string[]; writes: string[] };
};

/** A result as the thread has it: what the daemon says of its own, or what a source gave. */
function answerOf(output: string): { own: boolean; data: unknown } {
  const [, source, text = output] = /^<\S+ source="([^"]*)">([\s\S]*)<\/\S+>$/u.exec(output) ?? [];
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* Plain words. */
  }
  return { own: source === undefined || source === "daemon", data };
}
function outcome({ output, ms }: { output: string; ms: number }, why: boolean) {
  const { own, data } = answerOf(output);
  const { kind, reason, error } = (data ?? {}) as Record<string, unknown>;
  // The daemon gives a refusal or a failure as plain words, or with its kind.
  const problem =
    error ??
    (own && (typeof data === "string" || kind !== undefined) ? (reason ?? data) : undefined);
  const time = `${(ms / 1000).toFixed(1)} s`;
  const { phones } = (data ?? {}) as { phones?: { texts?: string; contacts?: string }[] };
  if (phones?.every(({ texts, contacts }) => (texts ?? contacts) === "unavailable"))
    return `NO, ${time}: no phone shares them`;
  if (problem === undefined) return `answered, ${time}`;
  return `NO, ${time}${why ? `: ${typeof problem === "string" ? problem : JSON.stringify(problem)}` : ""}`;
}

/** The plugins, sign-ins and phone readings of the installation, in a home that is thrown away. */
async function copyInto(
  home: string,
  live: { home: string; ledger: string; settings: NodeJS.Dict<string> },
) {
  await chmod(home, 0o700);
  const settings = join(home, ".overseer");
  const database = linuxLedgerPaths(home, {}).installed;
  await mkdir(settings, { mode: 0o700 });
  await mkdir(join(dirname(database), "plugin-state/oauth"), { recursive: true, mode: 0o700 });
  const kept = Object.entries(live.settings).filter(([name]) => SETTINGS.has(name));
  await writeFile(
    join(settings, "daemon.env"),
    kept.map(([name, value]) => `${name}=${JSON.stringify(value)}\n`).join(""),
    { mode: 0o600 },
  );
  for (const part of [
    ".overseer/plugins",
    ".overseer/onepassword.json",
    ".overseer/1password-sa.token",
    ".agents/plugins",
  ])
    if (existsSync(join(live.home, part)))
      await cp(join(live.home, part), join(home, part), {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });

  const signIns = join(dirname(live.ledger), "plugin-state/oauth");
  for (const file of existsSync(signIns) ? await readdir(signIns) : []) {
    if (!file.endsWith(".json")) continue;
    const state = JSON.parse(await readFile(join(signIns, file), "utf8"));
    delete state.tokens?.refresh_token;
    await writeFile(join(dirname(database), "plugin-state/oauth", file), JSON.stringify(state), {
      mode: 0o600,
    });
  }

  using from = openToRead(live.ledger);
  const copy = new Ledger(database);
  const to = copy.database;
  type Reading = { device_id: string; kind: string; reading: string | null };
  const readings = from
    .query<Reading, []>(
      `SELECT device_id, kind, reading FROM phone_readings JOIN android_devices USING(device_id)
       WHERE status = 'active' AND reading IS NOT NULL`,
    )
    .all();
  const line = from
    .query<{ id: string | null }, []>("SELECT full_line_device_id AS id FROM phone_line_settings")
    .get()?.id;
  const addPhone = (id: string) =>
    to
      .query(
        "INSERT OR IGNORE INTO android_devices VALUES (?, 'Phone', ?, 'active', '2026-01-01', NULL)",
      )
      .run(id, crypto.randomUUID());
  for (const { device_id: id, kind, reading } of readings) {
    // The phone line's own telephone is not the owner's.
    if (id === line) continue;
    addPhone(id);
    // It cannot be asked for a new one from here.
    to.query("INSERT INTO phone_readings VALUES (?, ?, 1, ?, 0)").run(id, kind, reading);
  }
  // Whether a phone shares its texts, contacts and files is enough here. None of them is copied.
  for (const [table, columns] of [
    ["phone_text_access", "device_id, revision, state, codes_held_back, since"],
    ["phone_contacts", "device_id, revision, state, version, read_at"],
    ["phone_file_access", "device_id, revision, photos, files"],
  ] as const) {
    // An installation from before these were read does not have the table.
    if (!from.query("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table)) continue;
    const shared = from
      .query<Record<string, string | number | null>, []>(
        `SELECT ${columns} FROM ${table} JOIN android_devices USING(device_id) WHERE status = 'active'`,
      )
      .all();
    for (const row of shared) {
      const values = Object.values(row);
      addPhone(String(row.device_id));
      to.query(`INSERT INTO ${table}(${columns}) VALUES (${values.map(() => "?").join(", ")})`).run(
        ...values,
      );
    }
  }
  copy.close();
  const plugins = from
    .query<{ plugin: string; permission_tier: string }, []>(
      "SELECT plugin, permission_tier FROM plugin_installations WHERE enabled = 1 ORDER BY plugin",
    )
    .all();
  return { database, plugins };
}

type Options = {
  envFile: string;
  home?: string;
  ledger?: string;
  why?: boolean;
  /** For the test of this check. */
  preloads?: readonly string[];
  env?: NodeJS.Dict<string>;
};
export async function checkCallSources(options: Options) {
  const home = await mkdtemp(join(tmpdir(), "overseer-call-sources-"));
  try {
    return await checkIn(home, options);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
async function checkIn(copyHome: string, options: Options) {
  const { envFile, home: liveHome = homedir(), why = false, preloads = [], env = {} } = options;
  const given = parseEnv(await readFile(envFile, "utf8"));
  const liveLedger =
    options.ledger ?? given.OVERSEER_DATABASE ?? linuxLedgerPaths(liveHome, given).installed;
  const live = { home: liveHome, ledger: liveLedger, settings: given };
  const copy = await copyInto(copyHome, live);
  // `fixtureCredentials` belongs to a running test, and this check also runs as a command.
  const credentials = join(copyHome, "credentials.json");
  await writeFile(credentials, JSON.stringify(fakeCodexCredentials()), { mode: 0o600 });
  const model = startCodexSseFixture();
  const line = startLine();
  const controlToken = crypto.randomUUID();
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const daemon = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      ...[...preloads, "reads-only-preload.ts", "voice-rehearsal-preload.ts"].flatMap((file) => [
        "--preload",
        join(import.meta.dir, file),
      ]),
      join(import.meta.dir, "../apps/control/src/main.ts"),
      "--desktop-owned",
    ],
    {
      cwd: join(copyHome, ".overseer"),
      env: {
        HOME: copyHome,
        PATH: given.PATH ?? process.env.PATH,
        OVERSEER_CHECK_HOME: liveHome,
        OVERSEER_CHECK_ORIGINS: [new URL(model.baseUrl).origin, line.url].join(","),
        // The installed layout. Without it the daemon does not open the owner's memory.
        OVERSEER_PRIMARY_HOST: "1",
        OVERSEER_DESKTOP_INSTANCE: "check-call-sources",
        OVERSEER_BACKGROUND_CHECKS: "0",
        OVERSEER_PORT: String(port),
        OVERSEER_CONTROL_TOKEN: controlToken,
        OVERSEER_T3_ORIGIN: "http://127.0.0.1:1",
        OVERSEER_T3_CREDENTIAL: join(copyHome, "absent-t3.json"),
        OVERSEER_BRAIN_CREDENTIALS: credentials,
        OVERSEER_BRAIN_BASE_URL: model.baseUrl,
        OVERSEER_VOICE_REHEARSAL_URL: line.url,
        ...env,
      },
      // It ends when this closes.
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let log = "";
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) log += decoder.decode(chunk, { stream: true });
  };
  const drained = Promise.all([drain(daemon.stdout), drain(daemon.stderr)]);

  const rows = new Map<string, Row>();
  const note = (source: string, more: Partial<Row>) =>
    rows.set(source, { source, ...rows.get(source), ...more });
  try {
    await until(() => {
      if (daemon.exitCode !== null)
        throw new Error(`The daemon did not start.${why ? `\n${log}` : " --why shows its log."}`);
      return log.includes(`overseerd listening on 127.0.0.1:${port}\n`);
    }, "the daemon to listen");
    const change = (what: string, body: object) =>
      fetch(`${origin}/v1/plugins/${what}`, {
        method: "POST",
        headers: { authorization: `Bearer ${controlToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const { plugin, permission_tier: permissionTier } of copy.plugins) {
      const enabled = await change("enable", { plugin, enabled: true });
      if (enabled.ok) await change("permission", { plugin, permissionTier });
      else note(plugin, { outbound: "NO, not enabled", inbound: "NO, not enabled" });
    }

    for (const direction of DIRECTIONS) {
      const call = await scriptedCall({ origin, controlToken, line, model, direction });
      note(PAGE[0], { [direction]: outcome(await call(...PAGE), why) });
      const listed = await call("list_connected_reads");
      const { servers = [] } = answerOf(listed.output).data as {
        servers?: { plugin: string; server: string }[];
      };
      for (const { plugin, server } of servers) {
        const source = plugin === server ? plugin : `${plugin} ${server}`;
        const catalog = await call("list_connected_reads", { plugin });
        const { servers: found = [] } = answerOf(catalog.output).data as {
          servers?: { server: string; tools?: Tool[]; reason?: string }[];
        };
        const app = found.find((entry) => entry.server === server);
        if (!app?.tools) {
          note(source, {
            [direction]: `NO, its tools are not there${why && app?.reason ? `: ${app.reason}` : ""}`,
          });
          continue;
        }
        const simple = app.tools.find(
          ({ inputSchema: { required, oneOf, anyOf } = {} }) =>
            !required?.length && !oneOf && !anyOf,
        );
        note(source, {
          [direction]: simple
            ? outcome(
                await call("read_connected_app", {
                  plugin,
                  server,
                  tool: simple.name,
                  argumentsJson: "{}",
                }),
                why,
              )
            : app.tools.length
              ? "lists its tools, every read needs arguments"
              : "NO, no tool is marked as a read",
        });
      }
      for (const [tool, args] of QUESTIONS)
        note(tool, {
          [direction]: listed.tools.includes(tool)
            ? outcome(await call(tool, args), why)
            : "not there",
        });
      for (const tool of listed.tools)
        if (!CONTROLS.has(tool) && !rows.get(tool)?.[direction])
          note(tool, { [direction]: "there, not asked" });
    }
  } finally {
    daemon.stdin.end();
    await daemon.exited;
    await drained;
    await model.stop();
    await line.stop();
  }

  using ledger = new Database(copy.database, { readonly: true });
  for (const { plugin, server, catalog_json: catalog } of ledger
    .query<{ plugin: string; server: string; catalog_json: string }, []>(
      "SELECT plugin, server, catalog_json FROM portable_mcp_tool_cache",
    )
    .all()) {
    const tools = { reads: [], unmarked: [], writes: [] } as NonNullable<Row["tools"]>;
    for (const { name, annotations: hints, sendsMessage } of JSON.parse(catalog) as Tool[])
      tools[
        hints?.readOnlyHint && !hints.destructiveHint && !sendsMessage
          ? "reads"
          : hints?.readOnlyHint === undefined && !hints?.destructiveHint && !sendsMessage
            ? "unmarked"
            : "writes"
      ].push(name);
    note(plugin === server ? plugin : `${plugin} ${server}`, { tools });
  }
  const heldBack = new Map<string, number>();
  for (const [, method, where] of log.matchAll(/^Reads only: held back (\S+) (.+)$/gmu)) {
    const request = why ? `${method} ${where}` : method!;
    heldBack.set(request, (heldBack.get(request) ?? 0) + 1);
  }
  return {
    rows: [...rows.values()],
    heldBack: [...heldBack].map(([request, times]) => `${times} ${request}`),
    leftOut: Object.keys(given).filter((name) => !SETTINGS.has(name)),
  };
}

export function report({ rows, heldBack, leftOut }: Awaited<ReturnType<typeof checkCallSources>>) {
  const lines = rows.flatMap(({ source, outbound = "not there", inbound = "not there", tools }) => [
    source,
    `  she calls:  ${outbound}`,
    `  they call:  ${inbound}`,
    ...Object.entries(tools ?? {}).map(
      ([kind, names]) => `  ${kind} (${names.length}): ${names.join(", ")}`,
    ),
  ]);
  return [
    ...lines,
    "",
    `Requests held back because they were not known reads: ${heldBack.join(", ") || "none"}`,
    `Settings that this check does not use: ${leftOut.join(", ") || "none"}`,
  ].join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "env-file": { type: "string" },
      ledger: { type: "string" },
      why: { type: "boolean" },
    },
  });
  if (!values["env-file"]) throw new Error("Give the settings of the daemon with --env-file.");
  const { "env-file": envFile, ledger, why } = values;
  console.log(report(await checkCallSources({ envFile, ledger, why })));
}
