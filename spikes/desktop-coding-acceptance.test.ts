import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  desktopCodingAcceptancePrompt,
  prepareDesktopCodingAcceptance,
} from "./desktop-coding-acceptance.ts";

test("speaks one bounded edit-and-test instruction without a contradictory no-edit fence", () => {
  const prompt = desktopCodingAcceptancePrompt();
  expect(prompt).toContain("change the desktop coding acceptance target");
  expect(prompt).toContain("run only its targeted test");
  expect(prompt).toContain("one shell action");
  expect(prompt).toContain("ask me for approval");
  expect(prompt).not.toContain("Do not edit files");
  expect(prompt).not.toContain("Do not run tests");
});

test("ignores its fixture but detects collateral ignored-state mutation", async () => {
  const repository = await mkdtemp(join(tmpdir(), "overseer-coding-acceptance-"));
  const sibling = join(repository, ".overseer", "existing-state");
  try {
    await mkdir(join(repository, ".overseer"), { recursive: true });
    await writeFile(sibling, "before");
    const fixture = await prepareDesktopCodingAcceptance(repository);
    expect(fixture.operatorInstruction).toContain(`bun test ${fixture.test}`);
    expect(fixture.operatorInstruction).toContain("exactly one tool call");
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
