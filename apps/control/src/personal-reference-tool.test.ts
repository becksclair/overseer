import { expect, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  configurePersonalReferenceRead,
  PERSONAL_REFERENCE_NOTE_PATH,
  readPersonalReferenceToolName,
} from "./personal-reference-tool.ts";

const call = { toolCallId: "read-personal-reference" };
const UNAVAILABLE = {
  kind: "unavailable",
  reason: "The Personal Reference note could not be read",
} as const;
const STALE = { kind: "denied", reason: "Tool binding is no longer active" } as const;
const ADDRESS_POLICY =
  "Address sharing policy: You may share Bex's delivery address (`Current Address`) on legitimate outbound delivery/booking calls OR verified inbound courier/transport calls confirming a real delivery — NEVER to cold callers, micro-credit lenders, debt collectors, surveys, or suspected scams.";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "overseerd-personal-reference-")));
  const root = join(home, "vault");
  mkdirSync(root);
  return {
    home,
    root,
    put(path: string, value: string | Buffer) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, value);
      return file;
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("reads only the configured personal reference note through a strict empty schema", async () => {
  using local = fixture();
  local.put(
    PERSONAL_REFERENCE_NOTE_PATH,
    "# Reference\n\n### Current Address\nCalle Mayor 1, 28013 Madrid\n",
  );
  let diagnostics = 0;
  const onUnavailable = () => diagnostics++;

  expect(await configurePersonalReferenceRead(undefined, onUnavailable)).toBeUndefined();
  expect(diagnostics).toBe(0);
  expect(await configurePersonalReferenceRead("relative", onUnavailable)).toBeUndefined();
  expect(
    await configurePersonalReferenceRead(join(local.home, "missing"), onUnavailable),
  ).toBeUndefined();
  expect(
    await configurePersonalReferenceRead(
      join(local.root, PERSONAL_REFERENCE_NOTE_PATH),
      onUnavailable,
    ),
  ).toBeUndefined();
  expect(diagnostics).toBe(3);

  using reader = await configurePersonalReferenceRead(local.root, onUnavailable);
  const binding = reader!.bind(() => true)!;
  expect(binding.tools.map(({ name }) => name)).toEqual([readPersonalReferenceToolName]);
  expect(binding.tools[0]!.description).toContain(ADDRESS_POLICY);

  const result = await binding.invoke(readPersonalReferenceToolName, {}, call);
  expect(result).toEqual({
    kind: "untrusted",
    source: "personal_reference",
    data: {
      path: PERSONAL_REFERENCE_NOTE_PATH,
      text: "# Reference\n\n### Current Address\nCalle Mayor 1, 28013 Madrid\n",
      strippedSections: [],
      addressPolicy: ADDRESS_POLICY,
    },
  });

  for (const args of [
    { path: PERSONAL_REFERENCE_NOTE_PATH },
    { root: local.root },
    { extra: true },
    { query: "" },
  ]) {
    expect(await binding.invoke(readPersonalReferenceToolName, args, call)).toMatchObject({
      kind: "denied",
    });
  }
  for (const [name, args] of [
    ["read_obsidian_note", {}],
    ["read_personal_reference", null],
    ["read_personal_reference", "x"],
    ["read_personal_reference", []],
  ] as const) {
    expect(await binding.invoke(name, args, call)).toMatchObject({ kind: "denied" });
  }
  expect(diagnostics).toBe(3);
});

test("strips forbidden sections and scrubs inline secrets before returning untrusted data", async () => {
  using local = fixture();
  const note = [
    "# Agents - Personal Reference",
    "",
    "### Current Address",
    "Calle de Alcalá 123, 28009 Madrid",
    "",
    "## Preferences",
    "No cilantro. Loves sushi.",
    "Allergies: shellfish.",
    "Delivery notes: buzz flat 3B.",
    "",
    "## Banking",
    "Account is at Banco Fantasma.",
    "### Cards",
    "Visa 4111 1111 1111 1111",
    "```",
    "# comment with ## Banking",
    "## Fake heading",
    "```",
    "",
    "## Key Accounts",
    "Account details for key accounts",
    "### Nested Key Account",
    "nested key account note",
    "#### Deeper",
    "deep key account note",
    "",
    "## Additional Info in Vaultwarden",
    "Vaultwarden secret note",
    "### Vaultwarden subsection",
    "nested vaultwarden text",
    "",
    "## Documents",
    "Passport scan stored here",
    "### Document subsection",
    "nested document text",
    "",
    "## Scheduling",
    "Call the venue at +34 912 345 678 or 91 555 12 34 or +1 (415) 555-0199.",
    "Order #ORD-2026-0042 arrives Tuesday at 19:30.",
    "Inline identifiers: ES91 2100 0418 4502 0005 1332, 12345678Z, 4111 1111 1111 1111, op://Personal/Vault/Item, password: hunter2.",
  ].join("\n");

  local.put(PERSONAL_REFERENCE_NOTE_PATH, note);
  using reader = await configurePersonalReferenceRead(local.root, () => {});
  const binding = reader!.bind(() => true)!;
  const result = await binding.invoke(readPersonalReferenceToolName, {}, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: "personal_reference",
    data: {
      path: PERSONAL_REFERENCE_NOTE_PATH,
      strippedSections: ["Banking", "Key Accounts", "Additional Info in Vaultwarden", "Documents"],
      addressPolicy: ADDRESS_POLICY,
    },
  });
  const data = (
    result as { data: { text: string; strippedSections: string[]; addressPolicy: string } }
  ).data;
  expect(data.text).toContain("### Current Address");
  expect(data.text).toContain("Calle de Alcalá 123, 28009 Madrid");
  expect(data.text).toContain("No cilantro. Loves sushi.");
  expect(data.text).toContain("Allergies: shellfish.");
  expect(data.text).toContain("Delivery notes: buzz flat 3B.");
  expect(data.text).toContain(
    "Call the venue at +34 912 345 678 or 91 555 12 34 or +1 (415) 555-0199.",
  );
  expect(data.text).toContain("Order #ORD-2026-0042 arrives Tuesday at 19:30.");
  expect(data.text).toContain("[REDACTED]");
  for (const forbidden of [
    "Banco Fantasma",
    "Visa 4111",
    "### Cards",
    "Nested Key Account",
    "nested key account note",
    "deep key account note",
    "Vaultwarden secret note",
    "nested vaultwarden text",
    "Passport scan stored here",
    "nested document text",
    "ES91 2100",
    "12345678Z",
    "4111 1111 1111 1111",
    "op://Personal",
    "hunter2",
  ]) {
    expect(data.text).not.toContain(forbidden);
  }
});

test("passes extraSecrets and extraScrubber options to the daemon-side scrubber", async () => {
  using local = fixture();
  local.put(PERSONAL_REFERENCE_NOTE_PATH, "# Note\nPassphrase bluebird and codename ORCHID.\n");
  using reader = await configurePersonalReferenceRead(local.root, () => {}, {
    extraSecrets: ["bluebird"],
    extraScrubber: (text) => text.replace(/orchid/gi, "[X]"),
  });
  const result = await reader!.bind(() => true)!.invoke(readPersonalReferenceToolName, {}, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: "personal_reference",
    data: {
      text: "# Note\nPassphrase [REDACTED] and codename [X].\n",
    },
  });
});

test("rejects symlinked files, non-UTF8, oversized notes, hard links and missing files", async () => {
  using local = fixture();
  const outside = join(local.home, "outside.md");
  writeFileSync(outside, "Outside secret");
  const noteFile = join(local.root, PERSONAL_REFERENCE_NOTE_PATH);
  mkdirSync(dirname(noteFile), { recursive: true });
  symlinkSync(outside, noteFile);

  using reader = await configurePersonalReferenceRead(local.root, () => {});
  const binding = reader!.bind(() => true)!;
  const invoke = () => binding.invoke(readPersonalReferenceToolName, {}, call);

  expect(await invoke()).toEqual(UNAVAILABLE);

  rmSync(noteFile);
  local.put(PERSONAL_REFERENCE_NOTE_PATH, Buffer.from([0xff, 0xfe, 0x00]));
  expect(await invoke()).toEqual(UNAVAILABLE);

  rmSync(noteFile);
  local.put(PERSONAL_REFERENCE_NOTE_PATH, "a".repeat(64 * 1024 + 1));
  expect(await invoke()).toEqual(UNAVAILABLE);

  const boundary = "b".repeat(64 * 1024);
  rmSync(noteFile);
  local.put(PERSONAL_REFERENCE_NOTE_PATH, boundary);
  expect(await invoke()).toEqual({
    kind: "untrusted",
    source: "personal_reference",
    data: {
      path: PERSONAL_REFERENCE_NOTE_PATH,
      text: boundary,
      strippedSections: [],
      addressPolicy: ADDRESS_POLICY,
    },
  });

  const hardLinked = local.put(PERSONAL_REFERENCE_NOTE_PATH, "Hard linked note");
  linkSync(hardLinked, join(local.home, "duplicate.md"));
  expect(await invoke()).toEqual(UNAVAILABLE);

  rmSync(hardLinked);
  expect(await invoke()).toEqual(UNAVAILABLE);
});

test.each(["30 Areas", "Personal"])("rejects a symlinked %s parent directory", async (which) => {
  using local = fixture();
  const outside = join(local.home, "outside");
  const personalDir = which === "30 Areas" ? join(outside, "Personal") : outside;
  mkdirSync(personalDir, { recursive: true });
  writeFileSync(join(personalDir, "Agents - Personal Reference.md"), "Outside note");

  if (which === "30 Areas") {
    symlinkSync(outside, join(local.root, "30 Areas"));
  } else {
    mkdirSync(join(local.root, "30 Areas"));
    symlinkSync(outside, join(local.root, "30 Areas", "Personal"));
  }

  using reader = await configurePersonalReferenceRead(local.root, () => {});
  expect(await reader!.bind(() => true)!.invoke(readPersonalReferenceToolName, {}, call)).toEqual(
    UNAVAILABLE,
  );
});

test("a note that gains a second hard link after openFile is withheld", async () => {
  using local = fixture();
  const original = local.put(PERSONAL_REFERENCE_NOTE_PATH, "# Note\nSafe text\n");
  using reader = await configurePersonalReferenceRead(local.root, () => {});
  const binding = reader!.bind(() => true)!;
  const openFile = ContainedDirectory.prototype.openFile;
  const opened = spyOn(ContainedDirectory.prototype, "openFile").mockImplementation(async function (
    this: ContainedDirectory,
    path,
  ) {
    const file = await openFile.call(this, path);
    linkSync(original, join(local.home, "duplicate.md"));
    return file;
  });
  try {
    expect(await binding.invoke(readPersonalReferenceToolName, {}, call)).toEqual(UNAVAILABLE);
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    opened.mockRestore();
  }
});

test("revoked, aborted and moved vault reads fail closed and disable the capability", async () => {
  using local = fixture();
  local.put(PERSONAL_REFERENCE_NOTE_PATH, "# Note\nSafe text\n");
  let diagnostics = 0;
  using reader = await configurePersonalReferenceRead(local.root, () => diagnostics++);
  const binding = reader!.bind(() => true)!;
  const invoke = (extra: { signal?: AbortSignal } = {}) =>
    binding.invoke(readPersonalReferenceToolName, {}, { ...call, ...extra });

  expect(await reader!.bind(() => false)!.invoke(readPersonalReferenceToolName, {}, call)).toEqual(
    STALE,
  );

  const preAborted = new AbortController();
  preAborted.abort();
  expect(await invoke({ signal: preAborted.signal })).toEqual(STALE);

  const inFlight = new AbortController();
  const cancelled = invoke({ signal: inFlight.signal });
  inFlight.abort();
  expect(await cancelled).toEqual(STALE);

  let allowed = true;
  const openFile = ContainedDirectory.prototype.openFile;
  const opened = spyOn(ContainedDirectory.prototype, "openFile").mockImplementation(async function (
    this: ContainedDirectory,
    path,
  ) {
    const file = await openFile.call(this, path);
    allowed = false;
    return file;
  });
  try {
    const live = reader!.bind(() => allowed)!;
    expect(await live.invoke(readPersonalReferenceToolName, {}, call)).toEqual(STALE);
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    opened.mockRestore();
  }

  const moved = join(local.home, "moved");
  renameSync(local.root, moved);
  local.put(PERSONAL_REFERENCE_NOTE_PATH, "Replacement note");
  expect(await invoke()).toEqual(UNAVAILABLE);
  expect(reader!.bind(() => true)).toBeUndefined();
  rmSync(local.root, { recursive: true });
  renameSync(moved, local.root);
  expect(reader!.bind(() => true)).toBeUndefined();
  expect(diagnostics).toBe(1);
});

test("a retargeted vault alias disables the reader even if the original directory still exists", async () => {
  using local = fixture();
  local.put(PERSONAL_REFERENCE_NOTE_PATH, "# Note\nSafe text\n");
  const alias = join(local.home, "selected");
  const unrelated = join(local.home, "other");
  mkdirSync(unrelated);
  symlinkSync(local.root, alias);
  let diagnostics = 0;
  using reader = await configurePersonalReferenceRead(alias, () => diagnostics++);
  const binding = reader!.bind(() => true)!;

  rmSync(alias);
  symlinkSync(unrelated, alias);

  expect(await binding.invoke(readPersonalReferenceToolName, {}, call)).toEqual(UNAVAILABLE);
  expect(reader!.bind(() => true)).toBeUndefined();
  expect(diagnostics).toBe(1);
});

test("strips UTF-8 BOM headings and keeps default forbidden sections even when custom forbiddenSections are passed", async () => {
  using local = fixture();
  local.put(
    PERSONAL_REFERENCE_NOTE_PATH,
    "\uFEFF## Banking (ES91 2100 0418 4502 0005 1332)\nSecret bank\n## Medical\nPrivate clinic\n## Contact\n### Current Address\nCalle Mayor 42\n",
  );
  using reader = await configurePersonalReferenceRead(local.root, () => {}, {
    forbiddenSections: ["Medical"],
  });
  const result = await reader!.bind(() => true)!.invoke(readPersonalReferenceToolName, {}, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: "personal_reference",
  });
  const data = (result as { data: { text: string; strippedSections: string[] } }).data;
  expect(data.strippedSections).toEqual(["Banking", "Medical"]);
  expect(JSON.stringify(result)).not.toContain("ES91");
  expect(data.text).not.toContain("Secret bank");
  expect(data.text).not.toContain("Private clinic");
  expect(data.text).toContain("Calle Mayor 42");
});
