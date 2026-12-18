export const EDITABLE_TABLE_FENCE = "editable-table" as const;

export type EditableTableAlignment = "none" | "left" | "center" | "right";

export interface EditableMarkdownTable {
  title?: string;
  headers: string[];
  alignments: EditableTableAlignment[];
  rows: string[][];
}

const delimiterCellPattern = /^:?-+:?$/;

function stripYamlQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseTitleMetadata(line: string): string | undefined {
  const metadata = /^title\s*:\s*(.*)$/i.exec(line.trim());
  if (metadata) return stripYamlQuotes(metadata[1]!.trim());
  if (line.trim().startsWith("# ")) return line.trim().slice(2).trim();
  return line.trim();
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  let start = 0;
  let end = trimmed.length;
  if (trimmed[start] === "|") start += 1;
  if (end > start && trimmed[end - 1] === "|") {
    let backslashes = 0;
    for (let index = end - 2; index >= start && trimmed[index] === "\\"; index -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) end -= 1;
  }
  const cells: string[] = [];
  let current = "";
  for (let index = start; index < end; index += 1) {
    const character = trimmed[index]!;
    if (character === "\\" && index + 1 < end && trimmed[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (character === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function parseAlignmentCell(cell: string): EditableTableAlignment | null {
  if (!delimiterCellPattern.test(cell)) return null;
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (left) return "left";
  if (right) return "right";
  return "none";
}

function escapeCell(value: string): string {
  return value
    .replace(/\r\n?|\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function alignmentMarker(alignment: EditableTableAlignment): string {
  switch (alignment) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

/**
 * Parses a single GFM Markdown table document, optionally preceded by a title line or a
 * `---` YAML-like metadata block (`title: ...`). Returns null when the source is not exactly
 * one valid table so callers can fall back to rendering the original fenced source.
 */
export function parseEditableMarkdownTable(source: string): EditableMarkdownTable | null {
  if (typeof source !== "string") return null;
  const normalized = source.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return null;
  const lines = normalized.split("\n");
  let title: string | undefined;
  let index = 0;

  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, candidate) => candidate > 0 && line.trim() === "---");
    if (end < 0) return null;
    for (let lineIndex = 1; lineIndex < end; lineIndex += 1) {
      const metadata = /^title\s*:\s*(.*)$/i.exec(lines[lineIndex]!.trim());
      if (metadata) title = stripYamlQuotes(metadata[1]!.trim());
    }
    index = end + 1;
  }

  while (index < lines.length && lines[index]!.trim() === "") index += 1;
  if (index >= lines.length) return null;

  if (!lines[index]!.includes("|")) {
    let headerIndex = index + 1;
    while (headerIndex < lines.length && lines[headerIndex]!.trim() === "") headerIndex += 1;
    if (headerIndex >= lines.length || !lines[headerIndex]!.includes("|")) return null;
    title = parseTitleMetadata(lines[index]!);
    index = headerIndex;
  }

  while (index < lines.length && lines[index]!.trim() === "") index += 1;
  if (index + 1 >= lines.length) return null;
  const headerLine = lines[index]!;
  const delimiterLine = lines[index + 1]!;
  if (!headerLine.includes("|") || !delimiterLine.includes("|")) return null;

  const headers = splitTableRow(headerLine);
  if (headers.length === 0) return null;
  const delimiterCells = splitTableRow(delimiterLine);
  if (delimiterCells.length !== headers.length) return null;
  const alignments: EditableTableAlignment[] = [];
  for (const cell of delimiterCells) {
    const alignment = parseAlignmentCell(cell);
    if (!alignment) return null;
    alignments.push(alignment);
  }

  const rows: string[][] = [];
  let rowIndex = index + 2;
  while (rowIndex < lines.length) {
    const line = lines[rowIndex]!;
    if (line.trim() === "") break;
    if (!line.includes("|")) return null;
    const cells = splitTableRow(line);
    const normalizedRow =
      cells.length === headers.length
        ? cells
        : cells.length < headers.length
          ? [...cells, ...Array<string>(headers.length - cells.length).fill("")]
          : cells.slice(0, headers.length);
    rows.push(normalizedRow);
    rowIndex += 1;
  }
  while (rowIndex < lines.length) {
    if (lines[rowIndex]!.trim() !== "") return null;
    rowIndex += 1;
  }

  return {
    ...(title !== undefined && title !== "" ? { title } : {}),
    headers,
    alignments,
    rows,
  };
}

/** Serializes an editable table back to a canonical GFM Markdown table. */
export function serializeEditableMarkdownTable(table: EditableMarkdownTable): string {
  if (table.headers.length === 0) return "";
  const width = table.headers.length;
  const headerCells = table.headers.map(escapeCell);
  const alignmentCells = Array.from({ length: width }, (_, column) =>
    alignmentMarker(table.alignments[column] ?? "none"),
  );
  const rowLines = table.rows.map((row) => {
    const cells = Array.from({ length: width }, (_, column) => escapeCell(row[column] ?? ""));
    return `| ${cells.join(" | ")} |`;
  });
  const tableLines = [
    `| ${headerCells.join(" | ")} |`,
    `| ${alignmentCells.join(" | ")} |`,
    ...rowLines,
  ];
  const title = table.title?.trim();
  return title ? `${title}\n\n${tableLines.join("\n")}` : tableLines.join("\n");
}
