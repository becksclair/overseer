import { constants, type Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";

/**
 * The ledger uses DELETE journaling. Once the file's timestamp is outside even a
 * whole-second clock tick, unchanged metadata can skip the peer check. During bursts,
 * on WAL databases and when file metadata is unavailable, let SQLite check every time.
 */
function stableFileStamp(path: string) {
  try {
    const stat = statSync(path, { bigint: true });
    if (Date.now() - Number(stat.ctimeMs) <= 1000 || existsSync(`${path}-wal`)) return;
    return `${stat.dev}/${stat.ino}/${stat.ctimeNs}/${stat.mtimeNs}/${stat.size}`;
  } catch {
    return;
  }
}

/**
 * Sample before reading so a racing commit can only cause an extra refresh. Never publish
 * a transaction's uncommitted view. Cache scheduling hints only, not rows or authority.
 */
export function ledgerHint<T>(database: Database, read: () => T): () => T {
  const pager = new Uint32Array(2); // Bun requires at least eight bytes for fileControl.
  const version = () =>
    database.fileControl(constants.SQLITE_FCNTL_DATA_VERSION, pager) === 0 ? pager[0] : undefined;
  let cached: { version: number; value: T; stamp?: string } | undefined;

  return () => {
    if (database.inTransaction) return read();
    let current = version();
    if (current === undefined) return read();
    const memory = database.filename === ":memory:";
    const stamp = memory ? undefined : stableFileStamp(database.filename);

    if (current === cached?.version) {
      if (memory || (stamp && cached.stamp === stamp)) return cached.value;
      // The pager sees every local commit, but learns about other writers only on a read.
      database.query("PRAGMA data_version").get();
      current = version();
      if (current === undefined) return read();
    }
    if (current !== cached?.version) cached = { version: current, value: read(), stamp };
    else cached.stamp = stamp;
    return cached.value;
  };
}
