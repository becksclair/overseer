import { existsSync } from "node:fs";
import { lstat, readlink, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  T3CredentialError,
  T3McpClient,
  T3OperatorManager,
  defaultT3CredentialPath,
  ensureLearningSkill,
  ensureT3OperatorProject,
  operatorSkillsDirectory,
  readT3Credential,
  t3AccessToken,
} from "@overseer/t3-operator";

/** Expose the shipped skill to this project's agents while preserving user-owned skills. */
export async function provisionMusicSkill(
  workspaceRoot: string,
  source = resolve(import.meta.dir, "../../../.agents/skills/music-playback"),
  legacySource?: string,
) {
  const skills = await operatorSkillsDirectory(workspaceRoot);
  if (!skills) return;
  const installed = join(skills, "music-playback");
  const link = () =>
    symlink(source, installed, "dir").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    });
  if ((await link()) !== false) return;
  // Repoint stale links and the old standalone installer's absolute checkout link.
  if (!(await lstat(installed)).isSymbolicLink()) return;
  if (
    (legacySource !== undefined && (await readlink(installed)) === legacySource) ||
    !(await stat(installed).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    ))
  ) {
    await unlink(installed).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await link();
  }
}

/**
 * Connect overseerd to the local T3 Code server as its approved MCP client, and resolve the
 * dedicated operator project (created with its instructions on first use).
 */
export async function createT3OperatorManager(options: {
  credentialPath?: string | undefined;
  origin?: string | undefined;
  projectId?: string | undefined;
  workspaceRoot: string;
  onError?: (error: unknown) => void;
}): Promise<T3OperatorManager> {
  const credentialPath = options.credentialPath ?? defaultT3CredentialPath();
  const credential = await readT3Credential(credentialPath);
  if (credential.expiresAt <= Date.now())
    throw new T3CredentialError(
      `The T3 Code credential expired on ${new Date(credential.expiresAt).toISOString()}. Run \`bun run t3:sign-in\` and approve Overseer in T3 Code.`,
    );
  const client = new T3McpClient({
    origin: options.origin ?? credential.origin,
    accessToken: t3AccessToken(credentialPath),
    clientName: "overseerd",
  });
  let projectId: string;
  let workspaceRoot = options.workspaceRoot;
  if (options.projectId) {
    // Even with a configured project, prove T3 is up and the credential works before serving.
    const project = await client.call<{ workspaceRoot: string }>("t3_project_read", {
      projectId: options.projectId,
    });
    workspaceRoot = project.workspaceRoot;
    projectId = options.projectId;
  } else projectId = await ensureT3OperatorProject(client, options.workspaceRoot);
  const appSkills = join(dirname(process.execPath), "../Resources/overseerd/skills");
  const packaged = existsSync(appSkills);
  const installs = await Promise.allSettled([
    provisionMusicSkill(
      workspaceRoot,
      packaged ? join(appSkills, "music-playback") : undefined,
      packaged ? join(homedir(), "projects/overseer/.agents/skills/music-playback") : undefined,
    ),
    ensureLearningSkill(
      workspaceRoot,
      packaged ? join(appSkills, "kate-learn/SKILL.md") : undefined,
    ),
  ]);
  const failures = installs.filter((install) => install.status === "rejected");
  if (failures.length)
    options.onError?.(
      new AggregateError(
        failures.map((failure) => failure.reason),
        "Could not install the operator skills",
      ),
    );
  return new T3OperatorManager({ client, projectId, onError: options.onError });
}
