import {
  T3CredentialError,
  T3McpClient,
  T3OperatorManager,
  defaultT3CredentialPath,
  ensureT3OperatorProject,
  readT3Credential,
  t3AccessToken,
} from "@overseer/t3-operator";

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
  if (options.projectId) {
    // Even with a configured project, prove T3 is up and the credential works before serving.
    await client.call("t3_project_read", { projectId: options.projectId });
    projectId = options.projectId;
  } else projectId = await ensureT3OperatorProject(client, options.workspaceRoot);
  return new T3OperatorManager({ client, projectId, onError: options.onError });
}
