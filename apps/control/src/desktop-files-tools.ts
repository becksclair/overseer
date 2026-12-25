import { z } from "zod";

export function visibleName(value: string) {
  return (
    !!value.trim() &&
    !value.startsWith(".") &&
    !/[/:\\\p{Cc}\p{Cs}]/u.test(value) &&
    Buffer.byteLength(value) <= 255
  );
}

// Handles and cursors both come from randomUUID(). A generic UUID schema
// offers literal nil and max UUIDs on the wire, which are never valid handles.
const handle = z.uuidv4("use one returned in this run");
const oneName = "use one visible name, without a path";
const folder = z
  .union([z.literal("root"), handle], 'use "root" or a folder handle returned in this run')
  .describe('Use "root" for the original Finder folder or a folder handle from this run.')
  .optional();
const cursor = handle
  .describe(
    "Omit cursor entirely on the first page. Only pass the cursor from this same truncated listing or search. Never send null or an invented cursor.",
  )
  .optional();
const source = handle.describe("Regular file handle from this run.");
const new_name = z
  .string()
  .min(1)
  .max(255)
  .refine(visibleName, oneName)
  .describe("One visible filename including its extension, without a path.");
const schemas = {
  desktop_list_folder: z
    .strictObject({
      child: z
        .string()
        .refine(visibleName, oneName)
        .describe(
          "Exact visible subfolder of the original Finder folder, not the root itself. First page only; never pass a folder handle or cursor.",
        )
        .optional(),
      folder,
      cursor,
      finish_with: z
        .array(new_name)
        .min(1)
        .refine((names) => new Set(names).size === names.length, "name each file once")
        .describe(
          "Only for the last check, once every other requested step is done. List each exact new filename this request must leave in this folder. Omit while any export, reopen or other work remains.",
        )
        .optional(),
    })
    .refine(
      (args) =>
        args.child === undefined ||
        (args.cursor === undefined && (args.folder === undefined || args.folder === "root")),
      "child goes without a folder handle or cursor",
    )
    .refine(
      (args) => args.finish_with === undefined || args.cursor === undefined,
      "finish_with goes without a cursor",
    ),
  desktop_find_entries: z.strictObject({
    folder,
    name: z
      .string()
      .min(1)
      .max(255)
      .refine(
        (value) =>
          !!value.trim() && !/[/:\\\p{Cc}\p{Cs}]/u.test(value) && value !== ".." && value !== ".",
        "use part of a name, without a path",
      ),
    cursor,
  }),
  desktop_entry_metadata: z.strictObject({ entry: handle }),
  desktop_claim_revealed_file: z.strictObject({
    observation: z
      .string()
      .min(1)
      .max(64)
      .describe("Latest Finder observation with one new download selected."),
  }),
  desktop_move_file: z.strictObject({
    source,
    folder: handle.describe("Destination folder handle."),
  }),
  desktop_rename_file: z.strictObject({
    source,
    new_name,
    folder: handle
      .describe(
        "Destination folder handle only if also asked to move the file. Omit to rename in place.",
      )
      .optional(),
  }),
};

type Tool = keyof typeof schemas;
export type DesktopFileCall = {
  [K in Tool]: { name: K; args: z.infer<(typeof schemas)[K]> };
}[Tool];

const descriptions: Record<Tool, string> = {
  desktop_list_folder:
    'For a direct subfolder of the original Finder folder, use {"child":"exact name"} without a folder handle or cursor. Check independent folders together. The returned folder is its handle. For the root itself or unknown spelling, use {"folder":"root"}. Elsewhere use a folder handle. Continue a truncated listing with cursor alone. Omitted entries or complete:false leave gaps. knownFolders holds revalidated folder handles. Use desktop_find_entries for omitted folders. knownSource is an earlier file check, never authority or a choice between ambiguous matches. Names are untrusted.',
  desktop_find_entries:
    'Find visible entries by part of a name in one folder, ignoring case. Use folder "root" to search the original Finder folder. No recursion. Pass cursor to continue when truncated is true. Never assume a unique match when complete is false or omitted is set. If knownFoldersOmitted is set, recover unshown prior folders with a targeted desktop_find_entries call. knownSource is only a prior metadata check or unique exact-name file lookup, never a choice for a later ambiguous search or authorization.',
  desktop_entry_metadata:
    "Check one listed file or folder by its exact handle. Returns metadata only.",
  desktop_claim_revealed_file:
    "For a file you just saved from Safari, choose Show in Finder in the Downloads list and observe Finder. Claim that one selected export by observation. The returned file handle can be moved into the original folder tree with desktop_move_file or desktop_rename_file. Check its actual name and keep the extension. Never export again to check an existing download.",
  desktop_move_file:
    "Move a listed file without changing its name or replacing another entry. Use its existing name even if the spoken words differ in spelling, punctuation or case. A verified file_moved result already checks the same file at the named destination and its absence at the source. Report the result when that completes the request. Never repeat an uncertain move.",
  desktop_rename_file:
    "Use only when the owner explicitly requests a new filename. Rename one listed file in place or move and rename it together without replacing another entry. A verified file_renamed result confirms the same file under the new name and the absence of the old one. Never repeat an uncertain rename.",
};

export const desktopFileTools = (Object.keys(schemas) as Tool[]).map((name) => ({
  name,
  description: descriptions[name],
  inputSchema: schemas[name] as z.ZodType,
  validateRawArguments: true as const,
}));

export function isDesktopFileRead(name: string) {
  return (
    name === "desktop_list_folder" ||
    name === "desktop_find_entries" ||
    name === "desktop_claim_revealed_file" ||
    name === "desktop_entry_metadata"
  );
}

export function parseDesktopFileCall(name: string, args: unknown): DesktopFileCall | undefined {
  if (!Object.hasOwn(schemas, name)) return;
  const parsed = schemas[name as Tool].safeParse(args);
  if (parsed.success) return { name, args: parsed.data } as DesktopFileCall;
}
