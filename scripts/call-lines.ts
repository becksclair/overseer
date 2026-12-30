/** An invented call as lines that start with `A:` for the assistant and `C:` for the caller. */
export const saidBy = (lines: readonly string[]) =>
  lines.map((line) => ({ isCaller: !line.startsWith("A:"), text: line.slice(2).trim() }));
