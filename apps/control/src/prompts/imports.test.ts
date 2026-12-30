import { expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";

const source = dirname(import.meta.dir);
const typescript = new Bun.Transpiler({ loader: "ts" });

/** The modules of this app that a module loads when it runs. Imports of types are gone by then. */
async function loads(path: string): Promise<string[]> {
  return typescript
    .scanImports(await Bun.file(path).text())
    .filter(({ kind, path: to }) => kind === "import-statement" && /^\..*\.ts$/.test(to))
    .map(({ path: to }) => join(dirname(path), to));
}

test("the prompts load nothing that loads them back", async () => {
  // Nearly every module reads the prompts. In a circle, the file that is loaded first decides
  // whether they are there yet, so a suite can pass while another one cannot even be loaded.
  const from = new Map([[join(import.meta.dir, "index.ts"), "the prompts"]]);
  const back: string[] = [];
  for (const [path] of from)
    for (const to of await loads(path)) {
      if (dirname(path) !== import.meta.dir && dirname(to) === import.meta.dir)
        back.push(`${relative(source, path)}, from ${from.get(path)}`);
      if (!from.has(to)) from.set(to, relative(source, path));
    }

  expect(from.size).toBeGreaterThan(2);
  expect(back).toEqual([]);
});
