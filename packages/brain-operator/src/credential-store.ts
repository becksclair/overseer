import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential,
} from "@earendil-works/pi-ai";

function isOAuthCredential(entry: unknown): entry is OAuthCredential {
  if (typeof entry !== "object" || entry === null) return false;
  const { type, access, refresh, expires } = entry as Record<string, unknown>;
  return (
    type === "oauth" &&
    typeof access === "string" &&
    typeof refresh === "string" &&
    typeof expires === "number"
  );
}

/**
 * Only a complete OAuth record is returned, on every read including a refresh's. Anything else
 * stored under the provider throws, so it reads as an invalid credential: Pi would otherwise
 * resolve it to no auth, or treat it as a sign-out mid-refresh, the same as absence.
 */
function storedEntry(
  all: Record<string, Credential>,
  providerId: string,
): OAuthCredential | undefined {
  const entry: unknown = all[providerId];
  if (entry === undefined) return undefined;
  if (!isOAuthCredential(entry))
    throw new Error("credential file entry is not an OAuth credential");
  return entry;
}

/**
 * Owner-only JSON credential file for the brain's providers. Writes go to a temp file that is
 * renamed into place at 0600, so a crash during a token refresh never tears the file or loses a
 * rotated refresh token. Writes are serialized within this process; one daemon owns the file.
 */
export class FileCredentialStore implements CredentialStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  async read(providerId: string): Promise<Credential | undefined> {
    return storedEntry(await this.load(), providerId);
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return Object.entries(await this.load()).map(([providerId, c]) => ({
      providerId,
      type: c.type,
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.serial(async () => {
      const all = await this.load();
      const current = storedEntry(all, providerId);
      const next = await fn(current);
      if (next === undefined) return current;
      all[providerId] = next;
      await this.save(all);
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.serial(async () => {
      const all = await this.load();
      delete all[providerId];
      await this.save(all);
    });
  }

  private async load(): Promise<Record<string, Credential>> {
    try {
      // A store written by hand or by another tool may be group- or world-readable.
      if (((await stat(this.path)).mode & 0o077) !== 0) await chmod(this.path, 0o600);
      const all: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (typeof all !== "object" || all === null || Array.isArray(all))
        throw new Error("credential file is not a JSON object");
      return all as Record<string, Credential>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  private async save(all: Record<string, Credential>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(all, null, 2), { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, this.path);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }
}
