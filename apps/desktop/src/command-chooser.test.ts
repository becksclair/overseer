import { expect, test } from "bun:test";
import { commandChooser } from "./command-chooser.ts";

const entry = { label: "fixture / checklist", id: "a".repeat(64) };

function setup() {
  let scope: string | undefined = "active";
  const views: unknown[] = [];
  const inserts: string[] = [];
  const preview = Promise.withResolvers<string>();
  const chooser = commandChooser({
    api: { list: async () => [entry], preview: async () => preview.promise },
    scope: () => scope,
    render: (view) => views.push(view),
    insert: (text) => inserts.push(text),
    close: () => views.push("closed"),
  });
  return {
    chooser,
    views,
    inserts,
    preview,
    change: (value?: string) => {
      scope = value;
    },
  };
}

test("only Insert adopts the reviewed literal once", async () => {
  const { chooser, views, inserts, preview } = setup();
  await chooser.load();
  expect(views.at(-1)).toEqual({ choices: [entry] });
  const pending = chooser.load(entry);
  chooser.insert();
  const text = "<b>Compare $ARGUMENTS</b>\n\n`literal`";
  preview.resolve(text);
  await pending;
  expect(views.at(-1)).toEqual({ label: entry.label, text });
  expect(inserts).toEqual([]);
  chooser.insert();
  chooser.insert();
  expect(inserts).toEqual([text]);
});

test("cancel, session changes and a busy or populated composer invalidate a selection", async () => {
  for (const timing of ["during", "after"]) {
    for (const change of ["cancel", "different", undefined]) {
      const { chooser, views, inserts, preview, change: set } = setup();
      await chooser.load();
      const pending = chooser.load(entry);
      preview.resolve("literal");
      if (timing === "after") await pending;
      if (change === "cancel") chooser.cancel();
      else set(change);
      await pending;
      chooser.insert();
      expect(views.at(-1)).toBe("closed");
      expect(inserts).toEqual([]);
    }
  }
});

test("a late skill preview cannot replace a command after the owner changes", async () => {
  const skill = { label: "Skill · " + entry.label, id: "b".repeat(64) };
  const { chooser, views, inserts, preview, change } = setup();
  await chooser.load();
  const pending = chooser.load(skill);
  expect(views.at(-1)).toEqual({ status: "Checking draft…" });
  change("another owner");
  expect(chooser.current()).toBe(false);
  expect(views.at(-1)).toBe("closed");
  change("active");
  await chooser.load();
  preview.resolve("Stale skill");
  await pending;
  chooser.insert();
  expect(views.at(-1)).toEqual({ choices: [entry] });
  expect(inserts).toEqual([]);
});
