import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  codingWorkerHost,
  DEFAULT_T3_ORIGIN,
  defaultT3CredentialPath,
  readT3Credential,
  T3CredentialError,
  T3McpClient,
  type CodingWorkerHost,
  type CodingWorkerTarget,
} from "@overseer/t3-operator";

export type WorkerConnection = { origin?: string; credentialPath?: string };

function localOrigin(origin: string) {
  const url = URL.parse(origin);
  return (
    url?.origin === origin &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}

/** A worker-only connection never creates an operator project or installs any skills. */
export function dedicatedCodingHost(
  target: CodingWorkerTarget,
  { origin, credentialPath }: WorkerConnection,
  operator: WorkerConnection & { projectId?: string },
  operatorRoot: () => Promise<string>,
): CodingWorkerHost {
  const primaryPath = resolve(operator.credentialPath ?? defaultT3CredentialPath());
  async function grant() {
    if (!origin || !localOrigin(origin) || !credentialPath || !isAbsolute(credentialPath))
      throw new Error(
        "Set OVERSEER_CODING_T3_ORIGIN to a local HTTP origin and OVERSEER_CODING_T3_CREDENTIAL to an absolute path",
      );
    if (resolve(credentialPath) === primaryPath)
      throw new Error("Use a separate T3 sign-in file for coding workers");
    // The usual sign-in hint points to the operator's file. Keep its renewal independent.
    const saved = await readT3Credential(credentialPath).catch((error: unknown) => {
      if (!(error instanceof T3CredentialError)) throw error;
      throw new T3CredentialError(
        "Check the sign-in at OVERSEER_CODING_T3_CREDENTIAL",
        error.reason,
      );
    });
    if (saved.origin !== origin || !saved.accessToken || !Number.isFinite(saved.expiresAt))
      throw new T3CredentialError(
        "The coding worker credential does not match its T3 origin",
        "invalid",
      );
    if (saved.expiresAt <= Date.now())
      throw new T3CredentialError("The coding worker T3 sign-in expired", "expired");
    return saved;
  }

  // A new sign-in needs both a new MCP session and a new namespace check. The lane
  // serializes each binding check with the operation it authorizes.
  let connection: { token: string; client: T3McpClient; host: CodingWorkerHost } | undefined;
  let bound: CodingWorkerHost | undefined;
  function current() {
    if (!bound) throw new Error("Coding workers are unavailable");
    return bound;
  }

  return {
    async binding() {
      bound = undefined;
      const { accessToken: token, origin: workerOrigin } = await grant();
      // The usual operator origin comes from its sign-in file, not an environment override.
      const primaryOrigin =
        operator.origin ??
        (await readT3Credential(primaryPath).catch(() => undefined))?.origin ??
        DEFAULT_T3_ORIGIN;
      if (workerOrigin === URL.parse(primaryOrigin)?.origin)
        throw new Error("Use a separate T3 server and sign-in for coding workers");
      if (connection?.token !== token) {
        const client = new T3McpClient({
          origin: workerOrigin,
          redirect: "error",
          signInHint: "Renew the separate worker sign-in at OVERSEER_CODING_T3_CREDENTIAL.",
          clientName: "overseerd",
          accessToken: async () => {
            if ((await grant()).accessToken !== token)
              throw new T3CredentialError("The coding worker T3 sign-in changed", "invalid");
            return token;
          },
        });
        connection = { token, client, host: codingWorkerHost(client, target) };
      }
      const { host, client } = connection;
      const binding = await host.binding();
      if (!binding) return;
      const project = await client.call<{ id: string; workspaceRoot: string }>("t3_project_read", {
        projectId: target.projectId,
      });
      if (project.id !== target.projectId || !isAbsolute(project.workspaceRoot))
        throw new Error("T3 returned an unexpected coding project");
      // Separate servers can register the same directory under different project IDs.
      const root = join(await realpath(project.workspaceRoot), sep);
      const primary = join(await realpath(await operatorRoot()), sep);
      if (project.id === operator.projectId || root.startsWith(primary) || primary.startsWith(root))
        throw new Error("Coding workers cannot share the operator workspace");
      bound = host;
      return binding;
    },
    launch: async (...args) => current().launch(...args),
    send: async (...args) => current().send(...args),
    read: async (...args) => current().read(...args),
    interrupt: async (...args) => current().interrupt(...args),
  };
}
