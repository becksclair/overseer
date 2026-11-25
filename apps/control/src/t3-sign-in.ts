import { DEFAULT_T3_ORIGIN, defaultT3CredentialPath, signInToT3 } from "@overseer/t3-operator";

/** Register overseerd as an MCP client of the local T3 Code server and store its credential. */
const path = process.env.OVERSEER_T3_CREDENTIAL ?? defaultT3CredentialPath();
const credential = await signInToT3({
  origin: process.env.OVERSEER_T3_ORIGIN ?? DEFAULT_T3_ORIGIN,
  path,
  onApprovalUrl(url) {
    console.log("Approve Overseer in T3 Code with Full access:");
    console.log(url);
    Bun.spawn(process.platform === "darwin" ? ["open", url] : ["xdg-open", url], {
      stdout: "ignore",
      stderr: "ignore",
    });
  },
});
console.log(
  `Signed in. Credential stored at ${path}; expires ${new Date(credential.expiresAt).toISOString()}.`,
);
