/**
 * A fresh private temp directory for a fixture file, owned by the `bun test` test that asked for
 * it: the directory is removed when that test finishes, whether it passed or failed. Call it from
 * a test body or `beforeEach`; one made in `beforeAll` is removed before the first test runs.
 * There is no unowned case. Outside the test runner, or while a file is still being collected,
 * Bun refuses the registration; the directory is removed again and that error is thrown.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "bun:test";

export async function freshTestDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  // Only the directory created here is removed; `force` tolerates a test that removed it first.
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    onTestFinished(remove);
  } catch (error) {
    await remove();
    throw error;
  }
  return directory;
}
