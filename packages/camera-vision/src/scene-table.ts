import type { SceneMs } from "./contract.ts";
import { PEOPLE, UNTRUSTED, sceneTime } from "./prompts.ts";

/**
 * One thing seen being moved, read off one frame. The table is worked out from these rather than
 * stored, so a replay can ask what was known at any moment, and a move goes when its frame does.
 */
export interface SceneMove {
  name: string;
  /** Where it was taken from, when the images showed it. */
  from?: string;
  to: string;
  sure: boolean;
  frameId: string;
  atMs: SceneMs;
  availableAtMs: SceneMs;
}

/** Everywhere one thing has been moved, oldest first. The last move gives its current place. */
export interface SceneRow {
  name: string;
  moves: readonly SceneMove[];
}

/**
 * Only what hands move is recorded. A table of everything in view was tried: the camera turns, so
 * 'left of the sink' became 'right of the sink' and a third of its entries were moves that never
 * happened.
 */
export const TABLE_INSTRUCTIONS = [
  "You record what the user's hands move. The images come from a moving camera worn or held by the user, in time order.",
  "Follow both hands through every image. Write one line for each thing picked up, put down, put away, taken out, handed over or thrown away, in exactly this form:",
  "name | from | to | SURE or UNSURE | image id",
  "From and to are places that stay put, such as 'counter left of the sink', 'upper cupboard above the sink' or 'dishwasher'. 'Hand' is also a place. Write - for from if the images do not show it.",
  "Small things are often put down or put away in a single image. Check the edges and what is inside open doors and drawers.",
  "Image id: the one image that shows it best.",
  "The camera moves, so a thing that only appears on another side of the picture has not moved. Write nothing for things no hand touches, and nothing for a thing that stays in the hand or is only being used.",
  "Use the name already in the list for the same thing. Give two similar things different names, with colour, size or label.",
  "State only what is visible. Use UNSURE when the thing or the place is hard to make out.",
  "Write NONE if nothing was moved.",
  PEOPLE,
  UNTRUSTED,
].join("\n");

/** Reads the agreed lines. A line about an image that was not shown has no evidence, so it is lost. */
export function parseMoves(
  reply: string,
  frameTimes: ReadonlyMap<string, SceneMs>,
  availableAtMs: SceneMs,
): { moves: SceneMove[]; rejected: number } {
  const moves: SceneMove[] = [];
  let rejected = 0;
  for (const line of reply.split("\n").map((text) => text.trim())) {
    if (!line || /^NONE\b/u.test(line)) continue;
    const [name, from, to, sure, image] = line.split("|").map((cell) => cell.trim());
    const frameId = image?.replace(/^\[|\]$/gu, "") ?? "";
    const atMs = frameTimes.get(frameId);
    if (!name || !from || !to || atMs === undefined) {
      rejected += 1;
      continue;
    }
    if (from.toLowerCase() === to.toLowerCase()) continue;
    moves.push({
      name,
      ...(from === "-" ? {} : { from }),
      to,
      sure: sure === "SURE",
      frameId,
      atMs,
      availableAtMs,
    });
  }
  return { moves, rejected };
}

function rowKey(name: string): string {
  return name.toLowerCase().replace(/^(?:the|a|an)\s+/u, "");
}

export function sceneRows(moves: readonly SceneMove[]): SceneRow[] {
  const rows = new Map<string, SceneMove[]>();
  for (const move of moves.toSorted((a, b) => a.atMs - b.atMs)) {
    const key = rowKey(move.name);
    rows.set(key, [...(rows.get(key) ?? []), move]);
  }
  return [...rows.values()].map((path) => ({ name: path[0]!.name, moves: path }));
}

export function tableText(rows: readonly SceneRow[]): string {
  if (rows.length === 0) return "(nothing yet)";
  return rows
    .map(({ name, moves }) => {
      const path = moves.map(({ atMs, from, to, sure, frameId }) => {
        const route = from ? `${from} -> ${to}` : `-> ${to}`;
        return `${sceneTime(atMs)} ${route}${sure ? "" : " (unsure)"} [${frameId}]`;
      });
      return `${name}: ${path.join("; ")}`;
    })
    .join("\n");
}
