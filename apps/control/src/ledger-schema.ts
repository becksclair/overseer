// Offline readers need the supported version without loading the migration code. A step that was
// released stays as it is: the ledgers that have taken it never take it again. What comes later is a
// step of its own, or is made as the ledger opens.
export const SCHEMA_VERSION = 101;
