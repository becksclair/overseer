import { beforeEach, expect, test } from "bun:test";
import {
  type Json,
  desktop,
  invoke,
  observe,
  service,
  useSkyDesktop,
} from "./sky-desktop-fixture.ts";
import { skyDesktop } from "./sky-desktop.ts";
import type { SkyNative } from "./sky-desktop-native.ts";

useSkyDesktop();

let observation: string;
const LIST = "desktop_list_menu_commands";
const PRESS = "desktop_press_menu_command";
const command = (path: string, extra: Json = {}) => ({
  path: path.split("/"),
  enabled: true,
  mark: null,
  shortcut: null,
  ...extra,
});
const refusal = (code: string, message: string) => ({ type: "error", code, message });
const changed = refusal("SnapshotStale", "macOS menu changed; list its commands again");
const found = async (find: string) => {
  const result = await invoke(LIST, { observation, find });
  return result.kind === "menu" && result.commands.map(({ id }) => id);
};
const names = ({ tools }: Pick<typeof desktop, "tools">) => tools.map(({ name }) => name);
const listings = () => service.requests.filter(({ type }) => type === "mac_menu");

beforeEach(async () => {
  service.capabilities.push("mac.menu.v1");
  service.menus.commands = [
    command("File/Save…", { shortcut: "Cmd+S" }),
    command("File/Export as PDF…"),
    command("Format/Make Rich Text", { shortcut: "Shift+Cmd+T" }),
    command("Format/Font/Bold", { mark: "✓" }),
    command("Edit/Paste", { enabled: false }),
  ];
  observation = (await observe()).id;
});

test("commands are listed with their menus, shortcuts and states, for the observed window only", async () => {
  expect(await invoke(LIST, { observation })).toEqual({
    kind: "menu",
    observationId: observation,
    window: { pid: 42, window_id: 7 },
    commands: [
      { id: 0, command: "File > Save…", shortcut: "Cmd+S" },
      { id: 1, command: "File > Export as PDF…" },
      { id: 2, command: "Format > Make Rich Text", shortcut: "Shift+Cmd+T" },
      { id: 3, command: "Format > Font > Bold", mark: "✓" },
      { id: 4, command: "Edit > Paste", disabled: true },
    ],
    remaining: 0,
  });
  expect(listings()[0]).toMatchObject({
    window: { window_id: "7", pid: 42 },
    snapshot_id: service.newest,
  });
  expect(service.actions()).toEqual([]);
});

test("find keeps each command's id, takes either ellipsis, and reads the menus once", async () => {
  expect(await found("export as pdf...")).toEqual([1]);
  expect(await found("format >")).toEqual([2, 3]);
  expect(await found("shift+cmd+t")).toEqual([2]);
  expect(await found("Print")).toEqual([]);
  expect(listings()).toHaveLength(1);
});

test("a long menu continues where the page ended", async () => {
  service.menus.commands = Array.from({ length: 900 }, (_, at) =>
    command(`Bookmarks/${"Folder ".repeat(4)}/Page ${at}`),
  );
  const seen: number[] = [];
  let skip: number | undefined = 0;
  let pages = 0;
  while (skip !== undefined) {
    const page = await invoke(LIST, { observation, skip });
    if (page.kind !== "menu") throw new Error(page.kind);
    seen.push(...page.commands.map(({ id }) => id));
    expect(seen.length + page.remaining).toBe(900);
    skip = page.next;
    pages++;
  }
  expect(seen).toEqual(service.menus.commands.map((_, at) => at));
  expect(pages).toBeGreaterThan(1);
});

test("an incomplete or background list says so", async () => {
  Object.assign(service.menus, { focused: false, complete: false });
  const result = await invoke(LIST, { observation });
  expect(result.kind === "menu" && result.note).toMatch(
    /does not have the keyboard.*can be missing/u,
  );
});

test("another look at the window brings the listed commands along, under their new ids", async () => {
  await invoke(LIST, { observation, find: "PDF" });
  service.menus.commands.splice(1, 0, command("File/Duplicate"));
  const again = await invoke("desktop_observe", {});
  if (again.kind !== "observation") throw new Error(again.kind);
  expect(again.menuCommands).toEqual([{ id: 2, command: "File > Export as PDF…" }]);
  const { id } = again.observation;
  // What she was not shown stays unknown, and the old list is gone.
  expect(await invoke(PRESS, { observation, command: 1 })).toMatchObject({ kind: "refused" });
  expect(await invoke(PRESS, { observation: id, command: 1 })).toMatchObject({
    kind: "refused",
    code: "UnknownCommand",
  });
  expect(await invoke(PRESS, { observation: id, command: 2 })).toMatchObject({ completed: true });
  expect(service.actions()).toHaveLength(1);
});

test("another look shows no commands when none were listed or none are left", async () => {
  expect(await invoke("desktop_observe", {})).not.toHaveProperty("menuCommands");
  expect(listings()).toEqual([]);
  observation = (await observe()).id;
  await invoke(LIST, { observation, find: "PDF" });
  service.menus.commands = [command("File/Save…")];
  const gone = await invoke("desktop_observe", {});
  expect(gone).not.toHaveProperty("menuCommands");
  expect(gone).toMatchObject({ menuNote: expect.stringMatching(/gone.*: 1\./u) });
  // Without a complete read, a missing command may just not have been shown.
  observation = (await observe()).id;
  await invoke(LIST, { observation });
  Object.assign(service.menus, { commands: [], complete: false });
  const partial = await invoke("desktop_observe", {});
  if (partial.kind !== "observation") throw new Error(partial.kind);
  expect(partial.menuNote).toMatch(/may still exist.*did not show all/u);
  expect(partial.menuNote).not.toContain("gone");
});

test("repeated commands keep their warnings and fit on a page", async () => {
  service.menus.commands = Array.from({ length: 900 }, (_, at) =>
    command(`Bookmarks/${"Folder ".repeat(4)}/Page ${at}`),
  );
  for (let skip: number | undefined = 0; skip !== undefined;) {
    const page = await invoke(LIST, { observation, skip });
    skip = page.kind === "menu" ? page.next : undefined;
  }
  Object.assign(service.menus, { focused: false, complete: false });
  const again = await invoke("desktop_observe", {});
  if (again.kind !== "observation") throw new Error(again.kind);
  const shown = again.menuCommands!.length;
  expect(shown).toBeLessThan(900);
  expect(again.menuNote).toContain(`not repeated here: ${900 - shown}.`);
  expect(again.menuNote).toMatch(/does not have the keyboard.*can be missing/u);
  const { id } = again.observation;
  expect(await invoke(PRESS, { observation: id, command: shown })).toMatchObject({
    code: "UnknownCommand",
  });
});

test("a look still works, and says so, when the menus cannot be read again", async () => {
  await invoke(LIST, { observation });
  service.menu = () => refusal("InvalidRequest", "no menu");
  const again = await invoke("desktop_observe", {});
  expect(again).toMatchObject({
    kind: "observation",
    menuNote: expect.stringContaining("could not be read again"),
  });
  expect(again).not.toHaveProperty("menuCommands");
});

test("a press sends the listed command and spends the observation", async () => {
  await invoke(LIST, { observation, find: "PDF" });
  const pressed = await invoke(PRESS, { observation, command: 1 });
  expect(pressed).toMatchObject({ kind: "action", action: PRESS, completed: true });
  expect(service.actions()).toEqual([{ kind: "press_menu", menu_id: "menu-1", command: 1 }]);
  expect(await invoke(PRESS, { observation, command: 1 })).toMatchObject({ kind: "refused" });
  expect(service.actions()).toHaveLength(1);
});

test("a command that was never listed for this observation is not sent", async () => {
  const unknown = { kind: "refused", code: "UnknownCommand" };
  expect(await invoke(PRESS, { observation, command: 1 })).toMatchObject(unknown);
  await invoke(LIST, { observation });
  expect(await invoke(PRESS, { observation, command: 5 })).toMatchObject(unknown);
  expect(service.actions()).toEqual([]);
});

test("only commands that were shown can be pressed", async () => {
  await invoke(LIST, { observation, find: "PDF" });
  expect(await invoke(PRESS, { observation, command: 0 })).toMatchObject({
    kind: "refused",
    code: "UnknownCommand",
  });
  expect(service.actions()).toEqual([]);
  await invoke(LIST, { observation, find: "Save" });
  expect(await invoke(PRESS, { observation, command: 1 })).toMatchObject({ completed: true });
});

test("changed menus are refused and can be listed again for the same observation", async () => {
  await invoke(LIST, { observation });
  service.act = () => changed;
  expect(await invoke(PRESS, { observation, command: 2 })).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("List them again"),
  });
  expect(service.actions()).toHaveLength(1);
  service.act = () => undefined;
  service.menus = { ...service.menus, menu_id: "menu-2" };
  expect(await invoke(PRESS, { observation, command: 2 })).toMatchObject({
    code: "UnknownCommand",
  });
  await invoke(LIST, { observation });
  expect(await invoke(PRESS, { observation, command: 2 })).toMatchObject({ completed: true });
  expect(service.actions().at(-1)).toMatchObject({ menu_id: "menu-2" });
});

test("a command that went out of reach is explained, and another can follow", async () => {
  await invoke(LIST, { observation });
  service.act = () =>
    refusal(
      "ActionUnsupportedForEnvironment",
      "The menu command is not enabled. Nothing was pressed.",
    );
  expect(await invoke(PRESS, { observation, command: 4 })).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("does not offer this command at the moment"),
  });
  service.act = () => undefined;
  await invoke(LIST, { observation });
  expect(listings()).toHaveLength(2);
  expect(await invoke(PRESS, { observation, command: 1 })).toMatchObject({ completed: true });
});

test("an older service or an app without menus is named as the limit", async () => {
  const limit = { kind: "refused", code: "ActionUnsupportedForEnvironment" };
  service.menu = () => refusal("ActionUnsupportedForEnvironment", "The app has no menu bar.");
  expect(await invoke(LIST, { observation })).toMatchObject(limit);
  service.capabilities = ["appshot_capture.v1"];
  const { id } = await observe();
  const asked = listings().length;
  expect(await invoke(LIST, { observation: id })).toMatchObject(limit);
  expect(listings()).toHaveLength(asked);
});

test("only a Mac offers the menu tools", () => {
  expect(names(desktop)).toEqual(expect.arrayContaining([LIST, PRESS]));
  const elsewhere = skyDesktop({} as SkyNative, { menus: false });
  expect(names(elsewhere)).not.toContain(LIST);
  expect(names(elsewhere)).not.toContain(PRESS);
  elsewhere.dispose();
});

const look = async () => {
  const result = await invoke("desktop_observe", { pid: 42, window_id: 7 });
  if (result.kind !== "observation") throw new Error(result.kind);
  return result;
};

test("a TextEdit window comes with the command that shows its kind of text", async () => {
  expect(await invoke("desktop_observe", {})).not.toHaveProperty("menuNote");
  service.windows[0]!.app_id = "com.apple.TextEdit";
  const rich = { id: 2, command: "Format > Make Rich Text", shortcut: "Shift+Cmd+T" };
  const shown = {
    menuCommands: [rich],
    menuNote: expect.stringContaining("Make Rich Text in menuCommands means that it is plain"),
  };
  const first = await look();
  expect(first).toMatchObject(shown);

  // It comes along with what was listed, once and first, and can be pressed like it.
  await invoke(LIST, { observation: first.observation.id, find: "Save" });
  const again = await look();
  expect(again.menuCommands?.map(({ id }) => id)).toEqual([2, 0]);
  const pressed = await invoke(PRESS, { observation: again.observation.id, command: 2 });
  expect(pressed).toMatchObject({ completed: true, ...shown });
});

test("a kind of text that could not be read is not implied, and can be read by listing", async () => {
  service.windows[0]!.app_id = "com.apple.TextEdit";
  const { commands } = service.menus;
  Object.assign(service.menus, { commands: [], complete: false });
  const partial = await look();
  expect(partial).not.toHaveProperty("menuCommands");
  expect(partial.menuNote).toContain("could not be read here");
  Object.assign(service.menus, { commands, complete: true });
  observation = partial.observation.id;
  expect(await found("Rich Text")).toEqual([2]);

  service.menu = () => refusal("InvalidRequest", "no menu");
  expect((await look()).menuNote).toContain("could not be read here");
});
