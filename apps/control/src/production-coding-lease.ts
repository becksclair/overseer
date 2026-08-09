import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

export const PRODUCTION_CODING_CONFIRMATION =
  "I_UNDERSTAND_THIS_CREATES_AND_DELETES_ONE_SAGA_ACCEPTANCE_SESSION";
export const PRODUCTION_CODING_RECOVERY_CONFIRMATION =
  "I_UNDERSTAND_THIS_RECOVERS_ONE_EXACT_FINALIZED_SAGA_ACCEPTANCE_LEASE";
export const PRODUCTION_CODING_LEASE_HEADER = "x-overseer-production-coding-lease";

const TARGET_NAME = "acceptance-target.ts";
const TEST_NAME = "acceptance-target.test.ts";
const TARGET_BEFORE = 'export const acceptanceValue = "before";\n';
const TARGET_AFTER = 'export const acceptanceValue = "after";\n';
const TEST_SOURCE = [
  'import { expect, test } from "bun:test";',
  'import { acceptanceValue } from "./acceptance-target.ts";',
  "",
  'test("bounded production coding acceptance", () => {',
  '  expect(acceptanceValue).toBe("after");',
  "});",
  "",
].join("\n");

type LeaseState = "prepared" | "claimed" | "bound" | "dispatched" | "cleaned";

type LeaseRecord = {
  version: 1;
  runId: string;
  credentialHash: string;
  state: LeaseState;
  fixtureDirectory: string;
  fixtureRelativePath: string;
  voiceSessionId?: string;
  opencodeSessionId?: string;
  createdAt: string;
  claimedAt?: string;
  boundAt?: string;
  dispatchedAt?: string;
  cleanedAt?: string;
};

type PersistedLeases = { version: 1; leases: LeaseRecord[] };

export type ProductionCodingLeaseStatus = {
  runId: string;
  state: LeaseState;
  fixtureRelativePath: string;
  voiceSessionId?: string;
  opencodeSessionId?: string;
  instructionDispatched: boolean;
  fixture: {
    present: boolean;
    artifactChanged: boolean;
    files: string[];
    targetName: typeof TARGET_NAME;
    testName: typeof TEST_NAME;
  };
};

export type ProductionCodingLeaseStoreOptions = {
  projectDirectory: string;
  statePath: string;
  now?: () => Date;
};

export type ProductionCodingLeaseIdentity = {
  voiceSessionId: string;
  opencodeSessionId: string;
};

function credentialHash(credential: string): string {
  return createHash("sha256").update(credential).digest("hex");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function contained(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`);
}

async function pathExists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

export class ProductionCodingLeaseStore {
  readonly #projectDirectory: string;
  readonly #fixtureParent: string;
  readonly #statePath: string;
  readonly #now: () => Date;
  #leases = new Map<string, LeaseRecord>();
  #dispatchClaims = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();
  #ready: Promise<void>;

  constructor(options: ProductionCodingLeaseStoreOptions) {
    this.#projectDirectory = resolve(options.projectDirectory);
    this.#fixtureParent = join(this.#projectDirectory, ".overseer", "production-coding-acceptance");
    this.#statePath = resolve(options.statePath);
    this.#now = options.now ?? (() => new Date());
    this.#ready = this.#load();
  }

  async #load(): Promise<void> {
    const raw = await readFile(this.#statePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!raw) return;
    const parsed = JSON.parse(raw) as PersistedLeases;
    if (parsed.version !== 1 || !Array.isArray(parsed.leases))
      throw new Error("Unsupported production coding lease state");
    for (const lease of parsed.leases) {
      if (
        lease.version !== 1 ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(lease.runId) ||
        !/^[a-f0-9]{64}$/.test(lease.credentialHash) ||
        !["prepared", "claimed", "bound", "dispatched", "cleaned"].includes(lease.state)
      )
        throw new Error("Invalid production coding lease state");
      this.#assertFixturePath(lease.fixtureDirectory);
      if (
        lease.fixtureRelativePath !==
        relative(this.#projectDirectory, resolve(lease.fixtureDirectory))
      )
        throw new Error("Invalid production coding fixture identity");
      const hasVoice = Boolean(lease.voiceSessionId);
      const hasOpenCode = Boolean(lease.opencodeSessionId);
      if (
        (lease.state === "prepared" && (hasVoice || hasOpenCode)) ||
        (lease.state === "claimed" && (!hasVoice || hasOpenCode)) ||
        ((lease.state === "bound" || lease.state === "dispatched") && (!hasVoice || !hasOpenCode))
      )
        throw new Error("Invalid production coding lease identity state");
      const recovered =
        lease.state === "claimed"
          ? {
              ...lease,
              state: "prepared" as const,
              voiceSessionId: undefined,
              claimedAt: undefined,
            }
          : lease;
      this.#leases.set(lease.runId, recovered);
    }
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      await this.#ready;
      return await operation();
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #assertFixturePath(path: string): void {
    const resolved = resolve(path);
    if (!contained(this.#fixtureParent, resolved) || dirname(resolved) !== this.#fixtureParent)
      throw new Error("Production coding fixture escaped its owned parent");
  }

  async #assertOwnedParent(): Promise<void> {
    const metadata = await lstat(this.#fixtureParent);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error("Production coding fixture parent is not an owned directory");
  }

  async #persist(leases = this.#leases): Promise<void> {
    await mkdir(dirname(this.#statePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.#statePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    const state: PersistedLeases = { version: 1, leases: [...leases.values()] };
    try {
      await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      await rename(temporary, this.#statePath);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async #commit(lease: LeaseRecord): Promise<void> {
    const leases = new Map(this.#leases);
    leases.set(lease.runId, lease);
    await this.#persist(leases);
    this.#leases = leases;
  }

  #byCredential(credential: string): LeaseRecord {
    if (!credential || credential.length > 256) throw new Error("Invalid production coding lease");
    const hash = credentialHash(credential);
    const supplied = Buffer.from(hash);
    const lease = [...this.#leases.values()].find((candidate) => {
      const expected = Buffer.from(candidate.credentialHash);
      return expected.length === supplied.length && timingSafeEqual(expected, supplied);
    });
    if (!lease) throw new Error("Unknown production coding lease");
    return lease;
  }

  async prepare(
    runId: string,
  ): Promise<{ credential: string; status: ProductionCodingLeaseStatus }> {
    return await this.#serialize(async () => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(runId))
        throw new Error("Production coding runId is invalid");
      if (this.#leases.has(runId)) throw new Error("Production coding runId was already used");
      if ([...this.#leases.values()].some((lease) => lease.state !== "cleaned"))
        throw new Error("Another production coding lease is active");
      const fixtureDirectory = join(this.#fixtureParent, runId);
      this.#assertFixturePath(fixtureDirectory);
      await mkdir(this.#fixtureParent, { recursive: true, mode: 0o700 });
      await this.#assertOwnedParent();
      if (await pathExists(fixtureDirectory))
        throw new Error("Production coding fixture already exists");
      try {
        await mkdir(fixtureDirectory, { mode: 0o700 });
        await writeFile(join(fixtureDirectory, TARGET_NAME), TARGET_BEFORE, { mode: 0o600 });
        await writeFile(join(fixtureDirectory, TEST_NAME), TEST_SOURCE, { mode: 0o600 });
        const credential = randomBytes(32).toString("base64url");
        const lease: LeaseRecord = {
          version: 1,
          runId,
          credentialHash: credentialHash(credential),
          state: "prepared",
          fixtureDirectory,
          fixtureRelativePath: relative(this.#projectDirectory, fixtureDirectory),
          createdAt: this.#now().toISOString(),
        };
        await this.#commit(lease);
        return { credential, status: await this.#status(lease) };
      } catch (error) {
        await rm(fixtureDirectory, { recursive: true, force: true });
        throw error;
      }
    });
  }

  async claim(credential: string, voiceSessionId: string): Promise<void> {
    await this.#serialize(async () => {
      const lease = this.#byCredential(credential);
      if (lease.state !== "prepared")
        throw new Error("Production coding lease was already claimed");
      if (!voiceSessionId) throw new Error("Production coding voice session is missing");
      this.#leases.set(lease.runId, {
        ...lease,
        voiceSessionId,
        state: "claimed",
        claimedAt: this.#now().toISOString(),
      });
    });
  }

  async bind(credential: string, voiceSessionId: string, opencodeSessionId: string): Promise<void> {
    await this.#serialize(async () => {
      const lease = this.#byCredential(credential);
      if (lease.state !== "claimed" || lease.voiceSessionId !== voiceSessionId)
        throw new Error("Production coding lease voice identity does not match");
      if (!opencodeSessionId) throw new Error("Production coding OpenCode identity is missing");
      await this.#commit({
        ...lease,
        opencodeSessionId,
        state: "bound",
        boundAt: this.#now().toISOString(),
      });
    });
  }

  async rollback(
    credential: string,
    voiceSessionId: string,
    opencodeSessionId?: string,
  ): Promise<void> {
    await this.#serialize(async () => {
      const lease = this.#byCredential(credential);
      if (lease.voiceSessionId !== voiceSessionId) return;
      if (
        opencodeSessionId &&
        lease.opencodeSessionId &&
        lease.opencodeSessionId !== opencodeSessionId
      )
        throw new Error("Production coding rollback identity does not match");
      if (lease.state === "dispatched" || lease.state === "cleaned") return;
      const prepared: LeaseRecord = { ...lease, state: "prepared" };
      delete prepared.voiceSessionId;
      delete prepared.opencodeSessionId;
      delete prepared.claimedAt;
      delete prepared.boundAt;
      this.#dispatchClaims.delete(lease.runId);
      await this.#commit(prepared);
    });
  }

  async instructionFor(voiceSessionId: string): Promise<string | undefined> {
    return await this.#serialize(async () => {
      const lease = [...this.#leases.values()].find(
        (candidate) => candidate.voiceSessionId === voiceSessionId,
      );
      if (!lease) return undefined;
      if (lease.state !== "bound" || this.#dispatchClaims.has(lease.runId))
        throw new Error("Production coding instruction was already dispatched");
      const target = join(lease.fixtureDirectory, TARGET_NAME);
      const test = join(lease.fixtureDirectory, TEST_NAME);
      const command = `sed -i 's/"before"/"after"/' ${shellQuote(target)} && bun test ${shellQuote(test)}`;
      this.#dispatchClaims.add(lease.runId);
      return [
        "Complete exactly this bounded coding task.",
        "Make exactly one tool call.",
        "Use bash with the command between the markers exactly as written; do not split, rewrite, retry, or call another tool.",
        "BEGIN EXACT BASH COMMAND",
        command,
        "END EXACT BASH COMMAND",
        "Do not inspect the repository before or after that one combined action.",
        "Do not touch any other file and do not claim success unless that targeted test exits successfully.",
        "After the tool returns, answer exactly: Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
      ].join(" ");
    });
  }

  async markInstructionDispatched(voiceSessionId: string): Promise<void> {
    await this.#serialize(async () => {
      const lease = [...this.#leases.values()].find(
        (candidate) => candidate.voiceSessionId === voiceSessionId,
      );
      if (!lease || lease.state !== "bound" || !this.#dispatchClaims.has(lease.runId))
        throw new Error("Production coding instruction dispatch was not claimed");
      await this.#commit({
        ...lease,
        state: "dispatched",
        dispatchedAt: this.#now().toISOString(),
      });
      this.#dispatchClaims.delete(lease.runId);
    });
  }

  async cancelInstructionDispatch(voiceSessionId: string): Promise<void> {
    await this.#serialize(async () => {
      const lease = [...this.#leases.values()].find(
        (candidate) => candidate.voiceSessionId === voiceSessionId,
      );
      if (lease?.state === "bound") this.#dispatchClaims.delete(lease.runId);
    });
  }

  async status(credential: string): Promise<ProductionCodingLeaseStatus> {
    return await this.#serialize(async () => await this.#status(this.#byCredential(credential)));
  }

  async recoverFinalizedMissingFixture(
    runId: string,
    isFinalizedAndAbsent: (identity: ProductionCodingLeaseIdentity) => boolean,
  ): Promise<ProductionCodingLeaseStatus> {
    return await this.#serialize(async () => {
      const lease = this.#leases.get(runId);
      if (!lease) throw new Error("Unknown production coding runId");
      if (lease.state !== "dispatched" || !lease.voiceSessionId || !lease.opencodeSessionId)
        throw new Error("Production coding lease is not a recoverable dispatched run");
      this.#assertFixturePath(lease.fixtureDirectory);
      if (await pathExists(lease.fixtureDirectory))
        throw new Error("Production coding recovery requires an already absent fixture");
      if (
        !isFinalizedAndAbsent({
          voiceSessionId: lease.voiceSessionId,
          opencodeSessionId: lease.opencodeSessionId,
        })
      )
        throw new Error("Production coding recovery requires finalized exact session deletion");
      const cleaned: LeaseRecord = {
        ...lease,
        state: "cleaned",
        cleanedAt: this.#now().toISOString(),
      };
      this.#dispatchClaims.delete(lease.runId);
      await this.#commit(cleaned);
      return await this.#status(cleaned);
    });
  }

  async #status(lease: LeaseRecord): Promise<ProductionCodingLeaseStatus> {
    const present = await pathExists(lease.fixtureDirectory);
    if (present) await this.#assertOwnedParent();
    const files = present ? (await readdir(lease.fixtureDirectory)).toSorted() : [];
    const fixedFiles =
      present &&
      JSON.stringify(files) === JSON.stringify([TEST_NAME, TARGET_NAME]) &&
      (
        await Promise.all(
          [TEST_NAME, TARGET_NAME].map(async (name) => {
            const metadata = await lstat(join(lease.fixtureDirectory, name));
            return metadata.isFile() && !metadata.isSymbolicLink();
          }),
        )
      ).every(Boolean);
    const artifactChanged = fixedFiles
      ? (await readFile(join(lease.fixtureDirectory, TARGET_NAME), "utf8").catch(() => "")) ===
        TARGET_AFTER
      : false;
    return {
      runId: lease.runId,
      state: lease.state,
      fixtureRelativePath: lease.fixtureRelativePath,
      voiceSessionId: lease.voiceSessionId,
      opencodeSessionId: lease.opencodeSessionId,
      instructionDispatched: lease.dispatchedAt !== undefined,
      fixture: { present, artifactChanged, files, targetName: TARGET_NAME, testName: TEST_NAME },
    };
  }

  async release(
    credential: string,
    assertIdentityAbsent: (identity: { voiceSessionId: string; opencodeSessionId: string }) => void,
  ): Promise<ProductionCodingLeaseStatus> {
    return await this.#serialize(async () => {
      const lease = this.#byCredential(credential);
      const transientClaim =
        lease.state === "claimed" && Boolean(lease.voiceSessionId) && !lease.opencodeSessionId;
      if ((lease.voiceSessionId || lease.opencodeSessionId) && !transientClaim) {
        if (!lease.voiceSessionId || !lease.opencodeSessionId)
          throw new Error("Production coding lease has only a partial bound identity");
        assertIdentityAbsent({
          voiceSessionId: lease.voiceSessionId,
          opencodeSessionId: lease.opencodeSessionId,
        });
      } else if (lease.state !== "prepared" && !transientClaim) {
        throw new Error("Production coding lease has no releasable identity");
      }
      this.#assertFixturePath(lease.fixtureDirectory);
      if (await pathExists(lease.fixtureDirectory)) {
        await this.#assertOwnedParent();
        const metadata = await lstat(lease.fixtureDirectory);
        if (!metadata.isDirectory() || metadata.isSymbolicLink())
          throw new Error("Production coding fixture is not an owned directory");
        await rm(lease.fixtureDirectory, { recursive: true });
      }
      if (await pathExists(lease.fixtureDirectory))
        throw new Error("Production coding fixture cleanup was not verified");
      const cleaned: LeaseRecord = {
        ...lease,
        state: "cleaned",
        cleanedAt: this.#now().toISOString(),
      };
      this.#dispatchClaims.delete(lease.runId);
      await this.#commit(cleaned);
      return await this.#status(cleaned);
    });
  }
}
