import { lstat, mkdir, realpath, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  T3CredentialError,
  T3McpClient,
  T3OperatorManager,
  defaultT3CredentialPath,
  ensureT3OperatorProject,
  readT3Credential,
  t3AccessToken,
} from "@overseer/t3-operator";

/** Expose the shipped skill to this project's agents while preserving user-owned skills. */
export async function provisionMusicSkill(
  workspaceRoot: string,
  source = resolve(import.meta.dir, "../../../.agents/skills/music-playback"),
) {
  const root = await realpath(workspaceRoot);
  if (root === (await realpath(homedir()))) return;
  const skills = join(root, ".agents", "skills");
  await mkdir(skills, { recursive: true });
  if ((await realpath(skills)) !== skills) return;
  const installed = join(skills, "music-playback");
  const link = () =>
    symlink(source, installed, "dir").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    });
  if ((await link()) !== false) return;
  // A link left by a removed checkout no longer resolves; repoint it at this one.
  if (
    (await lstat(installed)).isSymbolicLink() &&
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
  await provisionMusicSkill(workspaceRoot).catch((error: unknown) => {
    options.onError?.(
      new Error("Could not install the operator music-playback skill", { cause: error }),
    );
  });
  return new T3OperatorManager({ client, projectId, onError: options.onError });
}
