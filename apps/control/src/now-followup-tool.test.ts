import { expect, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  appendNowFollowupToolName,
  configureNowFollowupWrite,
  formatNowFollowupBullet,
  formatNowFollowupTrackingTag,
  insertBulletUnderSection,
  NOW_FOLLOWUP_DIRECTORY,
  NOW_FOLLOWUP_NOTE_PATH,
  NOW_FOLLOWUP_SECTIONS,
  resolveTrackedBulletInMarkdown,
  upsertTrackedBulletUnderSection,
} from "./now-followup-tool.ts";
import { summarizeNowFollowups } from "./live-context-briefing.ts";

const call = { toolCallId: "append-now-followup" };
const fixedNow = () => new Date("2026-12-18T09:05:00Z");
const UNAVAILABLE = {
  kind: "unavailable",
  reason: "The Now.md follow-up note could not be updated",
} as const;
const STALE = { kind: "denied", reason: "Tool binding is no longer active" } as const;

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "overseerd-now-followup-")));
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
    read(path: string) {
      return readFileSync(join(root, path), "utf8");
    },
    system() {
      const dir = join(root, NOW_FOLLOWUP_DIRECTORY);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("inserts under existing sections after the existing items and preserves the rest of the file", () => {
  const existing =
    "# Now\n\n## Needs review\n- existing review\n\n## Assistant Tasks\n- existing task\n\n## Waiting\n- existing waiting\n\n## Unrelated\nkeep me\n";

  expect(insertBulletUnderSection(existing, "Needs review", "- NEW")).toBe(
    "# Now\n\n## Needs review\n- existing review\n- NEW\n\n## Assistant Tasks\n- existing task\n\n## Waiting\n- existing waiting\n\n## Unrelated\nkeep me\n",
  );
  expect(insertBulletUnderSection(existing, "Assistant Tasks", "- NEW")).toBe(
    "# Now\n\n## Needs review\n- existing review\n\n## Assistant Tasks\n- existing task\n- NEW\n\n## Waiting\n- existing waiting\n\n## Unrelated\nkeep me\n",
  );
  expect(insertBulletUnderSection(existing, "Waiting", "- NEW")).toBe(
    "# Now\n\n## Needs review\n- existing review\n\n## Assistant Tasks\n- existing task\n\n## Waiting\n- existing waiting\n- NEW\n\n## Unrelated\nkeep me\n",
  );
});

test.each([...NOW_FOLLOWUP_SECTIONS])(
  "inserts into an empty %s section before the next heading and at EOF",
  (section) => {
    expect(insertBulletUnderSection(`## ${section}\n\n## Notes\nkeep\n`, section, "- NEW")).toBe(
      `## ${section}\n- NEW\n\n## Notes\nkeep\n`,
    );
    expect(insertBulletUnderSection(`## ${section}\n`, section, "- NEW")).toBe(
      `## ${section}\n- NEW\n`,
    );
    expect(insertBulletUnderSection(`## ${section}`, section, "- NEW")).toBe(
      `## ${section}\n- NEW\n`,
    );
  },
);

test.each([...NOW_FOLLOWUP_SECTIONS])(
  "creates a missing %s section at EOF with correct spacing and preserves existing content",
  (section) => {
    expect(insertBulletUnderSection("# Now\n\n## Other\n- item\n\n", section, "- NEW")).toBe(
      `# Now\n\n## Other\n- item\n\n## ${section}\n- NEW\n`,
    );
    expect(insertBulletUnderSection("# Now\n\n## Other\n- item\n", section, "- NEW")).toBe(
      `# Now\n\n## Other\n- item\n\n## ${section}\n- NEW\n`,
    );
    expect(insertBulletUnderSection("# Now", section, "- NEW")).toBe(
      `# Now\n\n## ${section}\n- NEW\n`,
    );
    expect(insertBulletUnderSection("", section, "- NEW")).toBe(`## ${section}\n- NEW\n`);
  },
);

test("preserves CRLF line endings, comments, unrelated sections and blank lines verbatim", () => {
  const existing =
    "# Now\r\n\r\n<!-- keep comment -->\r\n\r\n## Waiting\r\n- old\r\n\r\n## Unrelated\r\n\r\n\r\nend\r\n";
  expect(insertBulletUnderSection(existing, "Waiting", "- NEW")).toBe(
    "# Now\r\n\r\n<!-- keep comment -->\r\n\r\n## Waiting\r\n- old\r\n- NEW\r\n\r\n## Unrelated\r\n\r\n\r\nend\r\n",
  );
  expect(insertBulletUnderSection("# Now\r\n\r\n## Other\r\nkeep\r\n", "Waiting", "- NEW")).toBe(
    "# Now\r\n\r\n## Other\r\nkeep\r\n\r\n## Waiting\r\n- NEW\r\n",
  );
  expect(
    insertBulletUnderSection("# Now\r\n\r\n## Other\r\n\r\n", "Assistant Tasks", "- NEW"),
  ).toBe("# Now\r\n\r\n## Other\r\n\r\n## Assistant Tasks\r\n- NEW\r\n");
});

test("formats bullets with injectable now and timeZone values", () => {
  expect(
    formatNowFollowupBullet(
      { entry: "Call back about delivery", caller: "Marta", phoneNumber: "+34 912 345 678" },
      { now: fixedNow, timeZone: "UTC" },
    ),
  ).toBe("- [2026-12-18 09:05] (Marta, +34 912 345 678) Call back about delivery");

  expect(
    formatNowFollowupBullet(
      { entry: "Call back", caller: "Marta" },
      { now: fixedNow, timeZone: "Europe/Madrid" },
    ),
  ).toBe("- [2026-12-18 10:05] (Marta) Call back");

  expect(
    formatNowFollowupBullet(
      { entry: "Only phone", phoneNumber: "+1 (415) 555-0199" },
      { now: fixedNow },
    ),
  ).toBe("- [2026-12-18 09:05] (+1 (415) 555-0199) Only phone");

  expect(formatNowFollowupBullet({ entry: "No metadata" }, { now: fixedNow })).toBe(
    "- [2026-12-18 09:05] No metadata",
  );
});

test("sanitizes newline, markdown, comment and token injection in formatted bullets", () => {
  const bullet = formatNowFollowupBullet(
    {
      entry:
        "Follow up\n## Banking\r\nline\u2028sep ```evil``` <!-- hidden --> ES91 2100 0418 4502 0005 1332 12345678Z op://Personal/Vault/Item password: hunter2",
    },
    { now: fixedNow, timeZone: "UTC" },
  );
  expect(bullet).not.toContain("\n");
  expect(bullet).not.toContain("\r");
  expect(bullet).not.toContain("\u2028");
  expect(bullet).not.toContain("```");
  expect(bullet).not.toContain("<!--");
  expect(bullet).not.toContain("-->");
  expect(bullet).toContain("ES91 2100 0418 4502 0005 1332 12345678Z");
  expect(bullet).not.toContain("op://");
  expect(bullet).not.toContain("hunter2");
  expect(bullet).toContain("[REDACTED]");
  expect(bullet).toContain("Follow up");

  expect(
    formatNowFollowupBullet({ entry: "\n## Banking" }, { now: fixedNow, timeZone: "UTC" }),
  ).toBe("- [2026-12-18 09:05] Banking");
  expect(formatNowFollowupBullet({ entry: "```code```" }, { now: fixedNow, timeZone: "UTC" })).toBe(
    "- [2026-12-18 09:05] 'code'",
  );
});

test("appends scrubbed sanitized bullets to Now.md while keeping the caller phone intact", async () => {
  using local = fixture();
  local.system();
  local.put(NOW_FOLLOWUP_NOTE_PATH, "# Now\n\n## Needs review\n- existing\n");
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const result = await binding.invoke(
    appendNowFollowupToolName,
    {
      section: "Needs review",
      entry:
        "Follow up\n## Banking\r\nline\u2028sep ```evil``` <!-- hidden --> ES91 2100 0418 4502 0005 1332 12345678Z op://Personal/Vault/Item password: hunter2",
      caller: "Marta",
      phoneNumber: "+34 912 345 678",
    },
    call,
  );
  expect(result).toMatchObject({
    kind: "untrusted",
    source: "now_followup",
    data: { path: NOW_FOLLOWUP_NOTE_PATH, section: "Needs review" },
  });
  // The owner's note keeps their numbers. What goes back to the call has none of them.
  const returned = (result as { data: { bullet: string } }).data.bullet;
  expect(returned).toContain("(Marta, +34 912 345 678)");
  expect(returned).not.toMatch(/ES91|12345678Z|hunter2/u);

  const file = local.read(NOW_FOLLOWUP_NOTE_PATH);
  const bullet = file.split("\n").at(-2)!;
  expect(bullet).toContain("(Marta, +34 912 345 678)");
  expect(bullet).toContain("[REDACTED]");
  expect(bullet).not.toContain("```");
  expect(bullet).not.toContain("<!--");
  expect(bullet).toContain("ES91 2100 0418 4502 0005 1332 12345678Z");
  expect(bullet).not.toContain("op://");
  expect(bullet).not.toContain("hunter2");

  expect(file).toBe(`# Now\n\n## Needs review\n- existing\n${bullet}\n`);
  expect(file).not.toContain("\n## Banking");
  expect(file).not.toContain("hunter2");
  expect(file).not.toContain("op://");
});

test("appends to an existing CRLF Now.md without changing line endings or unrelated content", async () => {
  using local = fixture();
  local.system();
  const existing =
    "# Now\r\n\r\n<!-- keep comment -->\r\n\r\n## Waiting\r\n- old\r\n\r\n## Unrelated\r\n\r\n\r\nkeep\r\n";
  local.put(NOW_FOLLOWUP_NOTE_PATH, existing);
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const result = await writer!
    .bind(() => true)!
    .invoke(appendNowFollowupToolName, { section: "Waiting", entry: "CRLF bullet" }, call);
  expect(result).toMatchObject({ kind: "untrusted", source: "now_followup" });
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe(
    "# Now\r\n\r\n<!-- keep comment -->\r\n\r\n## Waiting\r\n- old\r\n- [2026-12-18 09:05] CRLF bullet\r\n\r\n## Unrelated\r\n\r\n\r\nkeep\r\n",
  );
});

test("rejects invalid section names, empty or oversized entries, extra fields and lone surrogates", async () => {
  using local = fixture();
  local.system();
  const existing = "## Needs review\n- existing\n";
  local.put(NOW_FOLLOWUP_NOTE_PATH, existing);
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const valid = { section: "Needs review", entry: "Valid entry" };
  const invalidCalls: [string, unknown][] = [
    [appendNowFollowupToolName, { ...valid, trackingId: "errand_private" }],
    [appendNowFollowupToolName, { ...valid, entry: "fake [id:errand_private]" }],
    [appendNowFollowupToolName, { ...valid, section: "Banking" }],
    [appendNowFollowupToolName, { ...valid, section: "needs review" }],
    [appendNowFollowupToolName, { ...valid, section: 3 }],
    [appendNowFollowupToolName, { ...valid, entry: "" }],
    [appendNowFollowupToolName, { ...valid, entry: "   " }],
    [appendNowFollowupToolName, { ...valid, entry: "x".repeat(501) }],
    [appendNowFollowupToolName, { ...valid, caller: "x".repeat(121) }],
    [appendNowFollowupToolName, { ...valid, phoneNumber: "1".repeat(41) }],
    [appendNowFollowupToolName, { ...valid, path: "../evil.md" }],
    [appendNowFollowupToolName, { ...valid, entry: "\ud800" }],
    [appendNowFollowupToolName, { ...valid, caller: "\udfff" }],
    [appendNowFollowupToolName, { ...valid, phoneNumber: "\ud800" }],
    [appendNowFollowupToolName, { ...valid, entry: "bad\0nul" }],
    ["wrong_tool", valid],
  ];
  for (const [name, args] of invalidCalls) {
    expect(await binding.invoke(name, args, call)).toMatchObject({ kind: "denied" });
  }
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe(existing);
});

test("rejects symlinked 00 System, symlinked Now.md and hard-linked Now.md without writing through them", async () => {
  using local = fixture();
  const outsideDir = join(local.home, "outside-system");
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, "Now.md");
  writeFileSync(outsideFile, "OUTSIDE\n");
  symlinkSync(outsideDir, join(local.root, NOW_FOLLOWUP_DIRECTORY));

  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const invoke = (entry: string) =>
    binding.invoke(appendNowFollowupToolName, { section: "Needs review", entry }, call);

  expect(await invoke("via symlinked directory")).toEqual(UNAVAILABLE);
  expect(readFileSync(outsideFile, "utf8")).toBe("OUTSIDE\n");

  rmSync(join(local.root, NOW_FOLLOWUP_DIRECTORY));
  local.system();
  const target = join(local.home, "target.md");
  writeFileSync(target, "TARGET\n");
  symlinkSync(target, join(local.root, NOW_FOLLOWUP_NOTE_PATH));
  expect(await invoke("via symlinked file")).toEqual(UNAVAILABLE);
  expect(readFileSync(target, "utf8")).toBe("TARGET\n");

  rmSync(join(local.root, NOW_FOLLOWUP_NOTE_PATH));
  const original = local.put(NOW_FOLLOWUP_NOTE_PATH, "## Needs review\n- existing\n");
  linkSync(original, join(local.home, "duplicate.md"));
  expect(await invoke("via hard-linked file")).toEqual(UNAVAILABLE);
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe("## Needs review\n- existing\n");
});

test("creates Now.md when 00 System exists and the file is absent", async () => {
  using local = fixture();
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const args = { section: "Waiting", entry: "Fresh follow-up" };

  expect(await binding.invoke(appendNowFollowupToolName, args, call)).toEqual(UNAVAILABLE);

  local.system();
  const result = await binding.invoke(appendNowFollowupToolName, args, call);
  expect(result).toEqual({
    kind: "untrusted",
    source: "now_followup",
    data: {
      path: NOW_FOLLOWUP_NOTE_PATH,
      section: "Waiting",
      bullet: "- [2026-12-18 09:05] Fresh follow-up",
    },
  });
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe(
    "## Waiting\n- [2026-12-18 09:05] Fresh follow-up\n",
  );
  expect(statSync(join(local.root, NOW_FOLLOWUP_NOTE_PATH)).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(local.root, NOW_FOLLOWUP_DIRECTORY))).toEqual(["Now.md"]);
});

test("revoked, aborted and in-flight revoked writes fail without modifying Now.md", async () => {
  using local = fixture();
  local.system();
  const existing = "## Needs review\n- existing\n";
  local.put(NOW_FOLLOWUP_NOTE_PATH, existing);
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const args = { section: "Needs review", entry: "Should not append" };

  expect(await writer!.bind(() => false)!.invoke(appendNowFollowupToolName, args, call)).toEqual(
    STALE,
  );

  const preAborted = new AbortController();
  preAborted.abort();
  expect(
    await binding.invoke(appendNowFollowupToolName, args, {
      ...call,
      signal: preAborted.signal,
    }),
  ).toEqual(STALE);

  const inFlight = new AbortController();
  const pending = binding.invoke(appendNowFollowupToolName, args, {
    ...call,
    signal: inFlight.signal,
  });
  inFlight.abort();
  expect(await pending).toEqual(STALE);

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
    const live = writer!.bind(() => allowed)!;
    expect(await live.invoke(appendNowFollowupToolName, args, call)).toEqual(STALE);
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    opened.mockRestore();
  }

  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe(existing);
  expect(readdirSync(join(local.root, NOW_FOLLOWUP_DIRECTORY))).toEqual(["Now.md"]);
});

test("a moved or retargeted vault root disables the writer until restart", async () => {
  using local = fixture();
  local.system();
  local.put(NOW_FOLLOWUP_NOTE_PATH, "## Needs review\n- existing\n");
  let diagnostics = 0;
  using writer = await configureNowFollowupWrite(local.root, () => diagnostics++, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const args = { section: "Needs review", entry: "After move" };

  const moved = join(local.home, "moved");
  renameSync(local.root, moved);
  local.system();
  local.put(NOW_FOLLOWUP_NOTE_PATH, "## Needs review\n- replacement\n");
  expect(await binding.invoke(appendNowFollowupToolName, args, call)).toEqual(UNAVAILABLE);
  expect(writer!.bind(() => true)).toBeUndefined();
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe("## Needs review\n- replacement\n");
  rmSync(local.root, { recursive: true });
  renameSync(moved, local.root);
  expect(writer!.bind(() => true)).toBeUndefined();
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe("## Needs review\n- existing\n");
  expect(diagnostics).toBe(1);

  using second = fixture();
  second.system();
  second.put(NOW_FOLLOWUP_NOTE_PATH, "## Needs review\n- existing\n");
  const alias = join(second.home, "selected");
  const unrelated = join(second.home, "other");
  mkdirSync(unrelated);
  symlinkSync(second.root, alias);
  let aliasDiagnostics = 0;
  using aliased = await configureNowFollowupWrite(alias, () => aliasDiagnostics++, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const aliasBinding = aliased!.bind(() => true)!;
  rmSync(alias);
  symlinkSync(unrelated, alias);
  expect(await aliasBinding.invoke(appendNowFollowupToolName, args, call)).toEqual(UNAVAILABLE);
  expect(aliased!.bind(() => true)).toBeUndefined();
  expect(aliasDiagnostics).toBe(1);
  expect(second.read(NOW_FOLLOWUP_NOTE_PATH)).toBe("## Needs review\n- existing\n");
});

test("concurrent appends both succeed without losing either bullet", async () => {
  using local = fixture();
  local.system();
  local.put(NOW_FOLLOWUP_NOTE_PATH, "# Now\n\n## Needs review\n- existing\n");
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;
  const first = binding.invoke(
    appendNowFollowupToolName,
    { section: "Needs review", entry: "First concurrent bullet" },
    call,
  );
  const second = binding.invoke(
    appendNowFollowupToolName,
    { section: "Needs review", entry: "Second concurrent bullet" },
    call,
  );
  const results = await Promise.all([first, second]);
  for (const result of results) {
    expect(result).toMatchObject({
      kind: "untrusted",
      source: "now_followup",
      data: { section: "Needs review" },
    });
  }
  const text = local.read(NOW_FOLLOWUP_NOTE_PATH);
  expect(text).toContain("- existing");
  expect(text).toContain("First concurrent bullet");
  expect(text).toContain("Second concurrent bullet");
  expect(text.match(/^- /gm)?.length).toBe(3);
  expect(text.startsWith("# Now\n\n## Needs review\n- existing\n")).toBe(true);
  expect(text.endsWith("\n")).toBe(true);
  expect(readdirSync(join(local.root, NOW_FOLLOWUP_DIRECTORY))).toEqual(["Now.md"]);
});

test("handles UTF-8 BOM without duplicating headings, rejects entries that sanitize to empty, and neutralizes embeds/HTML", async () => {
  using local = fixture();
  local.system();
  local.put(NOW_FOLLOWUP_NOTE_PATH, "\uFEFF## Needs review\n- existing\n");
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;

  expect(
    await binding.invoke(
      appendNowFollowupToolName,
      { section: "Needs review", entry: "<!-- -->" },
      call,
    ),
  ).toEqual({ kind: "denied", reason: "Invalid Now.md follow-up request" });

  const appended = await binding.invoke(
    appendNowFollowupToolName,
    {
      section: "Needs review",
      entry:
        "See ![[Private.md]], !<>[[Private2.md]], !<>[img](https://evil.example/track.png), ![paren](https://evil.example/a(b)), ![ref][id], ![ang](<https://evil.example/c>), !![double](https://evil.example/d), `<`` and ![img](https://evil.example) <script>alert(1)</script>",
    },
    call,
  );
  expect(appended).toMatchObject({ kind: "untrusted", source: "now_followup" });
  const text = local.read(NOW_FOLLOWUP_NOTE_PATH);
  expect(text.match(/^## Needs review$/gm)?.length).toBe(1);
  expect(text).not.toContain("![");
  expect(text).not.toContain("```");
  expect(text).not.toContain("<script>");
  expect(text).toContain("[[Private.md]]");
  expect(text).toContain("paren");
  expect(text).toContain("ref");
});

test("appends under decorated ATX and Setext headings without duplicating sections", () => {
  const decorated = "# Now\n\n## **Waiting**\n- old item\n\n## Next\n- other\n";
  const afterDecorated = insertBulletUnderSection(decorated, "Waiting", "- [2026] new item");
  expect(afterDecorated).toBe(
    "# Now\n\n## **Waiting**\n- old item\n- [2026] new item\n\n## Next\n- other\n",
  );
  expect(afterDecorated.match(/Waiting/g)?.length).toBe(1);

  const setext = "Waiting\n-------\n- old setext item\n\nOther\n-----\n- keep\n";
  const afterSetext = insertBulletUnderSection(setext, "Waiting", "- [2026] new setext item");
  expect(afterSetext).toBe(
    "Waiting\n-------\n- old setext item\n- [2026] new setext item\n\nOther\n-----\n- keep\n",
  );
  expect(afterSetext.match(/Waiting/g)?.length).toBe(1);
});

test("retries cleanly when Now.md is modified externally mid-append so concurrent edits are preserved", async () => {
  using local = fixture();
  local.system();
  const targetFile = local.put(NOW_FOLLOWUP_NOTE_PATH, "# Now\n\n## Waiting\n- initial\n");
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });
  const binding = writer!.bind(() => true)!;

  let injectedExternalEdit = false;
  const openFile = ContainedDirectory.prototype.openFile;
  const opened = spyOn(ContainedDirectory.prototype, "openFile").mockImplementation(async function (
    this: ContainedDirectory,
    path,
  ) {
    return await openFile.call(this, path);
  });
  const createExclusive = ContainedDirectory.prototype.createExclusiveFile;
  const created = spyOn(ContainedDirectory.prototype, "createExclusiveFile").mockImplementation(
    async function (this: ContainedDirectory, name, mode) {
      const handle = await createExclusive.call(this, name, mode);
      if (!injectedExternalEdit && name.endsWith(".tmp")) {
        injectedExternalEdit = true;
        // Simulate an external Obsidian edit landing between initial read and atomic rename.
        writeFileSync(targetFile, "# Now\n\n## Waiting\n- initial\n- external concurrent edit\n");
      }
      return handle;
    },
  );

  try {
    const result = await binding.invoke(
      appendNowFollowupToolName,
      { section: "Waiting", entry: "Follow-up after concurrent edit" },
      call,
    );
    expect(result).toMatchObject({ kind: "untrusted", source: "now_followup" });
    expect(opened).toHaveBeenCalledTimes(2);
    const finalContent = local.read(NOW_FOLLOWUP_NOTE_PATH);
    expect(finalContent).toContain("- initial");
    expect(finalContent).toContain("- external concurrent edit");
    expect(finalContent).toContain("Follow-up after concurrent edit");
    expect(readdirSync(join(local.root, NOW_FOLLOWUP_DIRECTORY))).toEqual(["Now.md"]);
  } finally {
    opened.mockRestore();
    created.mockRestore();
  }
});

test("tracked follow-ups deduplicate in place, move cleanly across sections, and preserve manual edits", async () => {
  using local = fixture();
  local.system();
  local.put(
    NOW_FOLLOWUP_NOTE_PATH,
    "# Now\n\n## Needs review\n- manual review note\n\n## Waiting\n- manual waiting note\n\n## Notes\n- keep me untouched\n",
  );
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });

  const trackingId = "errand_repair_42";
  const first = await writer!.upsertFollowup({
    section: "Waiting",
    entry: "Taller Norte · awaiting callback (in 2 hours)",
    caller: "Taller Norte",
    phoneNumber: "+34900111222",
    trackingId,
  });
  expect(first.ok).toBe(true);
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toContain(formatNowFollowupTrackingTag(trackingId));

  // Upserting the same trackingId in the same section updates in place without duplicates.
  const updated = await writer!.upsertFollowup({
    section: "Waiting",
    entry: "Taller Norte · callback delayed until 17:00",
    caller: "Taller Norte",
    phoneNumber: "+34900111222",
    trackingId,
  });
  expect(updated.ok).toBe(true);
  const afterUpdate = local.read(NOW_FOLLOWUP_NOTE_PATH);
  expect(
    afterUpdate
      .split("\n")
      .filter((line) => line.includes(formatNowFollowupTrackingTag(trackingId))),
  ).toHaveLength(1);
  expect(afterUpdate).toContain("callback delayed until 17:00");
  expect(afterUpdate).not.toContain("in 2 hours");
  expect(afterUpdate).toContain("- manual waiting note");

  // Moving the same trackingId to Needs review removes the old Waiting line and adds one Needs review line.
  const moved = await writer!.upsertFollowup({
    section: "Needs review",
    entry: "Taller Norte · callback deadline missed",
    caller: "Taller Norte",
    phoneNumber: "+34900111222",
    trackingId,
  });
  expect(moved.ok).toBe(true);
  const afterMove = local.read(NOW_FOLLOWUP_NOTE_PATH);
  expect(
    afterMove.split("\n").filter((line) => line.includes(formatNowFollowupTrackingTag(trackingId))),
  ).toHaveLength(1);
  const waitingSlice = afterMove.slice(
    afterMove.indexOf("## Waiting"),
    afterMove.indexOf("## Notes"),
  );
  expect(waitingSlice).not.toContain(trackingId);
  expect(waitingSlice).toContain("- manual waiting note");
  expect(afterMove).toContain("- manual review note");
  expect(afterMove).toContain("- keep me untouched");
});

test("an entry has the time of the zone that the owner is in when it is written", async () => {
  using local = fixture();
  local.system();
  let zone = "Europe/Madrid";
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    get timeZone() {
      return zone;
    },
  });
  await writer!.upsertFollowup({ section: "Waiting", entry: "Bike" });
  zone = "Asia/Tokyo";
  await writer!.upsertFollowup({ section: "Waiting", entry: "Lens" });
  const note = local.read(NOW_FOLLOWUP_NOTE_PATH);
  expect(note).toContain("- [2026-12-18 10:05] Bike");
  expect(note).toContain("- [2026-12-18 18:05] Lens");
});

test("resolveFollowup checks off exact tracked bullet, hides it from summarizeNowFollowups, scrubs notes, and is idempotent", async () => {
  using local = fixture();
  local.system();
  local.put(
    NOW_FOLLOWUP_NOTE_PATH,
    "# Now\n\n## Waiting\n- manual waiting item\n\n## Unrelated\n- manual unrelated note\n",
  );
  using writer = await configureNowFollowupWrite(local.root, () => {}, {
    now: fixedNow,
    timeZone: "UTC",
  });

  const trackingId = "errand_bike_99";
  await writer!.upsertFollowup({
    section: "Waiting",
    entry: "Taller Norte · awaiting quote callback. Código de verificación: 4471, el jueves",
    caller: "Taller Norte",
    phoneNumber: "+34900111222",
    trackingId,
  });

  // Before resolution, summarizeNowFollowups lists BOTH manual item and tracked errand.
  const openBefore = summarizeNowFollowups(local.read(NOW_FOLLOWUP_NOTE_PATH));
  expect(openBefore.some((line) => line.includes("Taller Norte"))).toBe(true);
  // A briefing for a call is made from these.
  expect(openBefore.join()).not.toContain("4471");
  expect(openBefore.some((line) => line.includes("manual waiting item"))).toBe(true);

  const resolved = await writer!.resolveFollowup({
    trackingId,
    resolutionNote:
      "Confirmed 52,50 € ready at 18:00. PIN: 5582, at the gate (secret password: hunter2)",
    targetMode: "check_off",
  });
  expect(resolved).toMatchObject({ ok: true, alreadyResolved: false });
  const afterResolve = local.read(NOW_FOLLOWUP_NOTE_PATH);
  expect(afterResolve).toContain("- [x] [2026-12-18 09:05]");
  expect(afterResolve).toContain("Código de verificación: 4471, el jueves");
  expect(afterResolve).toContain("Confirmed 52,50 € ready at 18:00. PIN: 5582, at the gate");
  expect(afterResolve).not.toContain("hunter2");
  expect(afterResolve).toContain("- manual waiting item");
  expect(afterResolve).toContain("- manual unrelated note");

  // After check-off, summarizeNowFollowups NO LONGER treats the resolved item as open.
  const openAfter = summarizeNowFollowups(afterResolve);
  expect(openAfter.some((line) => line.includes("Taller Norte"))).toBe(false);
  expect(openAfter.some((line) => line.includes("manual waiting item"))).toBe(true);

  // Resolving a second time OR resolving a missing trackingId is a harmless idempotent no-op.
  const resolvedAgain = await writer!.resolveFollowup({ trackingId });
  expect(resolvedAgain).toMatchObject({ ok: true, alreadyResolved: true });
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe(afterResolve);

  const resolvedMissing = await writer!.resolveFollowup({ trackingId: "errand_does_not_exist" });
  expect(resolvedMissing).toMatchObject({ ok: true, alreadyResolved: true });
  expect(local.read(NOW_FOLLOWUP_NOTE_PATH)).toBe(afterResolve);

  // Pure helper supports remove mode and preserves CRLF/BOM verbatim.
  const crlf = "\uFEFF# Now\r\n\r\n## Waiting\r\n- manual\r\n";
  const inserted = upsertTrackedBulletUnderSection(
    crlf,
    "Waiting",
    "- [ ] [2026-12-18 09:05] remove me [id:errand_rm]",
    "errand_rm",
  );
  const removed = resolveTrackedBulletInMarkdown(inserted, {
    trackingId: "errand_rm",
    targetMode: "remove",
  });
  expect(removed.changed).toBe(true);
  expect(removed.markdown).toBe(crlf);
});
