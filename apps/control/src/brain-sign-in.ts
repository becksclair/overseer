import { homedir } from "node:os";
import { join } from "node:path";
import { BrainSignInError, signInToBrain } from "@overseer/brain-operator";

/**
 * `overseerd --brain-sign-in`: signs the brain in to ChatGPT and stores its credential in a new
 * owner-only file, `OVERSEER_BRAIN_CREDENTIALS` or `~/.overseer/brain-credentials.json`. It
 * changes no other file or setting; the steps to opt in are printed at the end.
 */
const configured = process.env.OVERSEER_BRAIN_CREDENTIALS || undefined;
const destination = configured ?? join(homedir(), ".overseer", "brain-credentials.json");
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

try {
  const result = await signInToBrain({
    destination,
    signal: controller.signal,
    confirm: async (disclosure) => {
      console.log(disclosure);
      // No answer (end of input) is a no.
      const answer = prompt("Sign in now? [y/N]") ?? "";
      return /^y(es)?$/iu.test(answer.trim());
    },
    onDeviceCode: ({ verificationUri, userCode }) => {
      console.log(`Open ${verificationUri} and enter the code ${userCode}.`);
      console.log("Waiting for approval (Ctrl-C cancels)...");
    },
  });
  if (result.status === "declined") {
    console.log("Not signed in. Nothing was sent or stored.");
  } else {
    console.log(`Signed in. The brain's credential is stored at ${result.destination}.`);
    console.log("To use it for new conversations:");
    if (!configured)
      console.log(
        `  1. Add OVERSEER_BRAIN_CREDENTIALS=${result.destination} to ~/.overseer/daemon.env and restart Overseer.`,
      );
    console.log(
      `  ${configured ? "1" : "2"}. Choose Brain under Settings > Operator driver, or set OVERSEER_OPERATOR_DRIVER=brain.`,
    );
    console.log("     Existing conversations keep their driver until you Reset them.");
  }
} catch (error) {
  // Only refusals with fixed messages are shown; anything else could quote a server response.
  console.error(
    `Brain sign-in failed: ${error instanceof BrainSignInError ? error.message : "unexpected error"}`,
  );
  process.exitCode = 1;
}
