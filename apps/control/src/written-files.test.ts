import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { GIVE_UP_MS, until } from "@overseer/test-support";
import { watchWrittenFiles, type WrittenFiles } from "./written-files.ts";

let home: string;
let volumes: string;
let written: WrittenFiles;
const never = new AbortController().signal;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "written-home-"));
  volumes = await mkdtemp(join(tmpdir(), "written-volumes-"));
  for (const folder of ["Desktop/Notes", "Documents", "Downloads", "Library/Caches"])
    await mkdir(join(home, folder), { recursive: true });
  await mkdir(join(volumes, "Stick"));
  await writeFile(join(home, "Desktop/Notes/old.txt"), "before");
  const past = new Date(Date.now() - 60_000);
  await utimes(join(home, "Desktop/Notes/old.txt"), past, past);
  await watch(
    ...["Desktop/Notes", "Desktop", "Documents", "Downloads"].map((folder) => join(home, folder)),
    join(volumes, "Stick"),
  );
});
afterEach(async () => {
  setSystemTime();
  written.dispose();
  await rm(home, { recursive: true });
  await rm(volumes, { recursive: true });
});

const names = () => written.list()?.files.map(({ folder, name }) => `${folder}/${name}`);

/**
 * Starts to watch. Linux takes a moment to reach the folders inside, and does not tell what was
 * written there before, so this goes on until something in each of `folders` is noticed.
 */
async function watch(...folders: string[]) {
  written = watchWrittenFiles(home, volumes);
  for (const [index, folder] of folders.entries()) {
    const probe = join(folder, `probe-${index}.txt`);
    await until(async () => {
      await writeFile(probe, "probe");
      return written.list()?.files.some(({ name }) => name === basename(probe));
    });
    await rm(probe);
  }
}
/** Stops the clock this long after the file was last written, however long the test takes. */
const stopAfter = (path: string, ms: number) => setSystemTime(statSync(path).mtimeMs + ms);
/** What follows comes later than the file, also by a clock that runs a little behind. */
const later = (path: string) => until(() => Date.now() > statSync(path).mtimeMs + 20);
/** Dates that are kept in whole seconds can tell what follows from what was before. */
async function nextSecond() {
  const next = Math.floor(Date.now() / 1000 + 1) * 1000;
  await until(() => Date.now() >= next);
}

describe("files written during a request", () => {
  test("an app's save is listed with its folder and size, without the file it was prepared in", async () => {
    expect(written.list()).toEqual({ files: [], more: 0 });
    written.input();
    await writeFile(join(home, "Desktop/Notes/.draft.txt.sb-1"), "First line\n");
    await rename(
      join(home, "Desktop/Notes/.draft.txt.sb-1"),
      join(home, "Desktop/Notes/draft.txt"),
    );
    await written.settle(GIVE_UP_MS, never);
    expect(written.list()).toEqual({
      files: [{ name: "draft.txt", folder: "Desktop/Notes", bytes: 11, inputsSince: 0 }],
      more: 0,
    });
  });

  test("a later input leaves an earlier save behind it, until the file is written again", async () => {
    const path = join(home, "Documents/plan.txt");
    written.input();
    await writeFile(path, "one");
    await written.settle(GIVE_UP_MS, never);
    await later(path);
    written.input();
    expect(written.list()?.files).toMatchObject([{ name: "plan.txt", inputsSince: 1 }]);
    await later(path);
    await writeFile(path, "three");
    await until(() => written.list()?.files[0]?.inputsSince === 0);
    expect(written.list()?.files).toMatchObject([{ bytes: 5, inputsSince: 0 }]);
  });

  test("a change that writes nothing does not make an earlier save look like the latest", async () => {
    const path = join(home, "Documents/plan.txt");
    written.input();
    await writeFile(path, "one");
    await written.settle(GIVE_UP_MS, never);
    await later(path);
    written.input();
    await chmod(path, 0o600);
    await Bun.sleep(100);
    expect(written.list()?.files).toMatchObject([{ name: "plan.txt", inputsSince: 1 }]);
  });

  test("a file still being written is unfinished, and the wait goes on until it is complete", async () => {
    const path = join(home, "Desktop/export.pdf");
    written.input();
    await writeFile(path, "x");
    stopAfter(path, 99);
    await until(() => written.list()?.files[0]?.unfinished === true);
    let over = false;
    const wait = written.settle(GIVE_UP_MS, never).then(() => (over = true));
    for (let size = 2; size <= 10; size++) {
      await writeFile(path, "x".repeat(size));
      await Bun.sleep(25);
    }
    expect(over).toBe(false);
    stopAfter(path, 100);
    await wait;
    expect(written.list()?.files).toEqual([
      { name: "export.pdf", folder: "Desktop", bytes: 10, inputsSince: 0 },
    ]);
  });

  test("a download that goes on elsewhere does not end the wait", async () => {
    await mkdir(join(home, "Downloads/film.mov.download"));
    await until(() => !!names()?.length);
    written.input();
    setTimeout(() => void writeFile(join(home, "Downloads/film.mov.download/film.mov"), "x"), 20);
    setTimeout(() => void writeFile(join(home, "Desktop/late.txt"), "late"), 200);
    await written.settle(GIVE_UP_MS, never);
    expect(names()).toContain("Desktop/late.txt");
  });

  test("a document that is a folder inside is one file, saved whole or in place", async () => {
    const prepared = join(home, "Library/Caches/notes.rtfd");
    await mkdir(prepared);
    await writeFile(join(prepared, "TXT.rtf"), "text");
    await rename(prepared, join(home, "Desktop/notes.rtfd"));
    await written.settle(GIVE_UP_MS, never);
    expect(written.list()?.files).toEqual([
      { name: "notes.rtfd", folder: "Desktop", inputsSince: 0 },
    ]);
    await writeFile(join(home, "Desktop/notes.rtfd/picture.png"), "png");
    await Bun.sleep(100);
    expect(names()).toEqual(["Desktop/notes.rtfd"]);
    await mkdir(join(home, "Desktop/New folder"));
    await Bun.sleep(100);
    expect(names()).toEqual(["Desktop/notes.rtfd"]);
  });

  test("a document that was there before is listed when an app writes inside it", async () => {
    written.dispose();
    const song = join(home, "Music/song.logicx");
    await mkdir(join(song, "Alternatives/000"), { recursive: true });
    await writeFile(join(song, "Alternatives/000/ProjectData"), "old");
    const past = new Date(Date.now() - 60_000);
    for (const inner of ["Alternatives/000/ProjectData", "Alternatives/000", "Alternatives", ""])
      await utimes(join(song, inner), past, past);
    await nextSecond();
    await watch();
    written.input();
    await until(async () => {
      await writeFile(join(song, "Alternatives/000/ProjectData"), "new");
      return names()?.length;
    });
    await written.settle(GIVE_UP_MS, never);
    expect(written.list()?.files).toMatchObject([
      { name: "song.logicx", folder: "Music", inputsSince: 0 },
    ]);
    await later(join(song, "Alternatives/000/ProjectData"));
    written.input();
    await chmod(join(song, "Alternatives/000/ProjectData"), 0o600);
    await Bun.sleep(100);
    expect(written.list()?.files).toMatchObject([{ name: "song.logicx", inputsSince: 1 }]);
  });

  test("a file that was ready before the save moved it into place belongs to the save", async () => {
    const ready = join(home, "Library/Caches/ready.csv");
    await writeFile(ready, "ready");
    await later(ready);
    written.input();
    await rename(ready, join(home, "Downloads/ready.csv"));
    await written.settle(GIVE_UP_MS, never);
    expect(written.list()?.files).toMatchObject([{ name: "ready.csv", inputsSince: 0 }]);
  });

  test("the home folder and the folders in iCloud Drive go by the names Finder shows", async () => {
    written.dispose();
    const mobile = "Library/Mobile Documents";
    const files = {
      "loose.txt": "home folder/loose.txt",
      [`${mobile}/com~apple~CloudDocs/a~b/tax.txt`]: "iCloud Drive/a~b/tax.txt",
      [`${mobile}/com~apple~CloudDocs/top.txt`]: "iCloud Drive/top.txt",
      [`${mobile}/com~apple~TextEdit/Documents/draft.txt`]: "iCloud Drive/TextEdit/draft.txt",
    };
    const ignored = join(home, mobile, "iCloud~some~app/state.db");
    for (const path of [...Object.keys(files).map((file) => join(home, file)), ignored])
      await mkdir(dirname(path), { recursive: true });
    await watch(...Object.keys(files).map((file) => join(home, dirname(file))));
    await writeFile(ignored, "state");
    for (const file of Object.keys(files)) await writeFile(join(home, file), "x");
    await until(() => names()?.length === Object.keys(files).length);
    expect(names()?.toSorted()).toEqual(Object.values(files).toSorted());
  });

  test("a home folder that cannot be watched is not an empty list", () => {
    const blind = watchWrittenFiles(join(home, "missing"), volumes);
    expect(blind.list()).toBeUndefined();
    blind.dispose();
  });

  test("a save that never reached the disk stays absent, and waiting for it ends", async () => {
    written.input();
    const start = performance.now();
    await written.settle(80, never);
    expect(performance.now() - start).toBeGreaterThanOrEqual(75);
    expect(written.list()).toEqual({ files: [], more: 0 });
  });

  test("a file that was only touched, moved away or kept outside the owner's folders is no save", async () => {
    // Its own date of birth cannot be set, only left behind.
    await nextSecond();
    written.dispose();
    await watch(join(home, "Desktop/Notes"), join(home, "Documents"));
    const past = new Date(Date.now() - 60_000);
    await writeFile(join(home, "Library/Caches/index.txt"), "app");
    await writeFile(join(home, "Documents/gone.txt"), "gone");
    await rm(join(home, "Documents/gone.txt"));
    await writeFile(join(home, "Documents/kept.txt"), "kept");
    await until(() => names()?.includes("Documents/kept.txt") ?? false);
    expect(names()).toEqual(["Documents/kept.txt"]);
    await utimes(join(home, "Desktop/Notes/old.txt"), past, past);
    await Bun.sleep(100);
    expect(names()).toEqual(["Documents/kept.txt"]);
  });

  test("what an app writes in its own media library is not listed", async () => {
    const library = join(home, "Pictures/Photos Library.photoslibrary/database");
    await mkdir(library, { recursive: true });
    await writeFile(join(library, "Photos.sqlite"), "x");
    await writeFile(join(home, "Desktop/photo.txt"), "photo");
    await until(() => !!names()?.length);
    expect(names()).toEqual(["Desktop/photo.txt"]);
  });

  test("a download still arriving is unfinished, whatever is inside it", async () => {
    const partial = join(home, "Downloads/report.csv.download");
    await mkdir(partial);
    await writeFile(join(partial, "report.csv"), "half");
    stopAfter(join(partial, "report.csv"), 0);
    await until(() => !!names()?.length);
    expect(written.list()?.files).toEqual([
      {
        name: "report.csv.download",
        folder: "Downloads",
        inputsSince: 0,
        unfinished: true,
        quietSeconds: 0,
      },
    ]);
  });

  test("a download says how long nothing has arrived in it", async () => {
    const partial = join(home, "Downloads/report.csv.download");
    await mkdir(partial);
    const inside = join(partial, "report.csv");
    const start = Date.now() + 10_000;
    const arrives = async (ms: number) => {
      await writeFile(inside, "some more");
      await utimes(inside, new Date(ms), new Date(ms));
    };
    setSystemTime(start + 1500);
    await until(async () => {
      await arrives(start);
      return written.list()?.files[0]?.quietSeconds === 1;
    });
    await until(async () => {
      await arrives(start + 1000);
      return written.list()?.files[0]?.quietSeconds === 0;
    });
  });

  test("another disk counts, and what does not fit the list is counted", async () => {
    await writeFile(join(volumes, "Stick/photo.txt"), "photo");
    await until(() => names()?.includes("Stick/photo.txt") ?? false);
    for (let i = 0; i < 14; i++) await writeFile(join(home, `Desktop/n${i}.txt`), "n");
    await until(() => written.list()?.more === 3);
    expect(written.list()?.files).toHaveLength(12);
    expect(names()?.[0]).toBe("Desktop/n13.txt");
  });

  test("stopping the request ends the wait and the watching", async () => {
    const stop = new AbortController();
    const waiting = written.settle(60_000, stop.signal);
    stop.abort();
    await waiting;
    written.dispose();
    expect(written.list()).toBeUndefined();
  });
});
