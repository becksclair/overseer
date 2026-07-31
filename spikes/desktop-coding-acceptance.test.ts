import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareDesktopCodingAcceptance } from "./desktop-coding-acceptance.ts";

test("ignores its fixture but detects collateral ignored-state mutation", async () => {
  const repository = await mkdtemp(join(tmpdir(), "overseer-coding-acceptance-"));
  const sibling = join(repository, ".overseer", "existing-state");
  try {
    await mkdir(join(repository, ".overseer"), { recursive: true });
    await writeFile(sibling, "before");
    const fixture = await prepareDesktopCodingAcceptance(repository);
    await fixture.create();
    await Bun.write(fixture.target, 'export const acceptanceValue = "after";\n');
    expect((await fixture.verify(true)).siblingStateUnchanged).toBe(true);
    await writeFile(sibling, "after");
    expect((await fixture.verify(true)).siblingStateUnchanged).toBe(false);
    await fixture.cleanup();
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
});
