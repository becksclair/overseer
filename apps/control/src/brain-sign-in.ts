import { homedir } from "node:os";
import { join } from "node:path";
import { BrainSignInError, brainOptInSteps, signInToBrain } from "@overseer/brain-operator";

/**
 * `overseerd --brain-sign-in`: signs the brain in to ChatGPT and stores its credential in a new
 * owner-only file, `OVERSEER_BRAIN_CREDENTIALS` or `~/.overseer/brain-credentials.json`. It
 * changes no other file or setting; the steps to opt in are shown before consent and at the end.
 */
const destination =
  process.env.OVERSEER_BRAIN_CREDENTIALS || join(homedir(), ".overseer", "brain-credentials.json");
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

/** One line of stdin, or undefined at end of input; rejects as soon as `signal` aborts. */
function readLine(signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      signal.removeEventListener("abort", onAbort);
      process.stdin.pause();
    };
    const onData = (chunk: string) => {
      buffered += chunk;
      const end = buffered.indexOf("\n");
      if (end < 0) return;
      cleanup();
      resolve(buffered.slice(0, end));
    };
    const onEnd = () => {
      cleanup();
      resolve(buffered || undefined);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    if (signal.aborted) return reject(signal.reason);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    signal.addEventListener("abort", onAbort, { once: true });
    process.stdin.resume();
  });
}

try {
  const result = await signInToBrain({
    destination,
    signal: controller.signal,
    confirm: async (disclosure) => {
      console.log(disclosure);
      process.stdout.write("Sign in now? [y/N] ");
      // No answer (end of input) is a no.
      const answer = (await readLine(controller.signal)) ?? "";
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
    for (const step of brainOptInSteps(result.destination)) console.log(`  ${step}`);
  }
} catch (error) {
  // Only refusals with fixed messages are shown; anything else could quote a server response.
  console.error(
    `Brain sign-in failed: ${error instanceof BrainSignInError ? error.message : "unexpected error"}`,
  );
  process.exitCode = 1;
}
