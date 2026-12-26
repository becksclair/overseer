import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { runtimeDatabasePath } from "./runtime-fixture.ts";

const folders: string[] = [];
const left = () => folders.filter((folder) => existsSync(folder));
/** What a file closes after its tests still finds its database. */
afterEach(() => expect(left()).toEqual(folders.slice(-1)));
afterAll(() => expect(left()).toEqual([]));

test.each(["one", "another"])("the folder of a database goes with its test (%s)", () => {
  folders.push(dirname(runtimeDatabasePath()));
  expect(left()).toEqual(folders.slice(-1));
});
