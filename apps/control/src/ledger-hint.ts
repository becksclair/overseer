import { constants, type Database } from "bun:sqlite";

/**
 * Asks SQLite whether anything was committed since, which takes it a microsecond, and reads only
 * then. Sample before reading so a racing commit can only cause an extra refresh. Never publish
 * a transaction's uncommitted view. Cache scheduling hints only, not rows or authority.
 */
export function ledgerHint<T>(database: Database, read: () => T): () => T {
  const pager = new Uint32Array(2); // Bun requires at least eight bytes for fileControl.
  const version = () =>
    database.fileControl(constants.SQLITE_FCNTL_DATA_VERSION, pager) === 0 ? pager[0] : undefined;
  let cached: { version: number; value: T } | undefined;

  return () => {
    if (database.inTransaction) return read();
    // The pager sees every local commit, but learns about other writers only on a read.
    if (database.filename !== ":memory:") database.query("PRAGMA data_version").get();
    const current = version();
    if (current === undefined) return read();
    if (current !== cached?.version) cached = { version: current, value: read() };
    return cached.value;
  };
}
