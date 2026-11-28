import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { OperatorModelChoice } from "@overseer/protocol";
import type { OperatorModelSelection } from "./index.ts";
import type { T3McpClient } from "./mcp-client.ts";

export type ProblemReportLaunch = {
  requestId: string;
  title: string;
  message: string;
  choice?: OperatorModelChoice;
  images: Array<{ name: string; mime: string; dataBase64: string }>;
};

type Project = {
  id: string;
  workspaceRoot: string;
  defaultModelSelection?: OperatorModelSelection | null;
};

const exec = promisify(execFile);
async function git(directory: string, ...args: string[]) {
  const result = await exec("git", ["-C", directory, ...args], {
    timeout: 20_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return result.stdout;
}

export async function findRegisteredProject(client: T3McpClient, workspaceRoot: string) {
  let cursor: number | undefined;
  do {
    const page: { projects: Project[]; nextCursor?: number | null } = await client.call(
      "t3_project_list",
      cursor === undefined ? {} : { cursor },
    );
    const project = page.projects.find((item) => item.workspaceRoot === workspaceRoot);
    if (project) return project;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return undefined;
}

export async function reportProject(client: T3McpClient) {
  const directory = process.env.OVERSEER_PROJECT_DIR || join(homedir(), "projects", "overseer");
  // Development daemons run in linked checkouts. The first entry is the repository's main worktree.
  const [main] = (await git(directory, "worktree", "list", "--porcelain", "-z")).split("\0");
  if (!main?.startsWith("worktree ")) throw new Error("Cannot locate the Overseer source checkout");
  const workspaceRoot = await realpath(main.slice("worktree ".length));
  const project = await findRegisteredProject(client, workspaceRoot);
  if (!project) throw new Error("Open the Overseer source repository as a project in T3 Code");
  return project;
}

export async function savedDefaultModel(
  project: Project,
): Promise<OperatorModelSelection | undefined> {
  if (project.defaultModelSelection) return project.defaultModelSelection;
  // Project reads return null when a new thread inherits the local T3 environment setting.
  const settingsFile = join(
    process.env.T3CODE_HOME ?? join(homedir(), ".t3"),
    "userdata",
    "settings.json",
  );
  let raw: string;
  try {
    raw = await readFile(settingsFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(raw).defaultModelSelection ?? undefined;
}

export async function reportWorkspaceStrategy(directory: string) {
  const remotes = (await git(directory, "remote")).trim().split("\n").filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) {
    const branch = (await git(directory, "symbolic-ref", "--short", "HEAD")).trim();
    return { type: "worktree", baseRef: branch, startFromOrigin: false };
  }
  // Query HEAD itself: refs/remotes/origin/HEAD can be absent or stale after a branch rename.
  const refs = await git(directory, "ls-remote", "--symref", remote, "HEAD");
  const branch = /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(refs)?.[1];
  if (!branch) throw new Error("Cannot resolve the Overseer repository's remote default branch");
  return { type: "worktree", baseRef: `${remote}/${branch}`, startFromOrigin: true };
}
