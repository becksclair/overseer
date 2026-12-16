import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { desktopMeter, type DesktopAdapterRecord } from "./desktop-provider-meter.ts";
import { terraResponses } from "./desktop-terra.ts";

export type Arm = "deepseek" | "terra";

function privateDirectory(path: string) {
  const stat = lstatSync(path);
  return (
    stat.isDirectory() &&
    stat.uid === process.getuid?.() &&
    !(stat.mode & 0o077) &&
    realpathSync(path) === path
  );
}

export function desktopExperiment(env: NodeJS.ProcessEnv, machine: () => boolean) {
  const arm = env.OVERSEER_DESKTOP_EVAL_ARM;
  if (arm === undefined) return;
  if ((arm !== "deepseek" && arm !== "terra") || !machine())
    throw new Error("Unrecognized desktop evaluation");
  const home = env.HOME ?? "";
  const trace = env.OVERSEER_DESKTOP_EVAL_TRACE ?? "";
  const dir = dirname(trace);
  const model = arm === "terra" ? "gpt-6.1-terra" : FIREWORKS_BRAIN_MODEL;
  const provider = arm === "terra" ? ("openai" as const) : ("fireworks" as const);
  if (
    !/^\/private\/tmp\/ovj-[a-zA-Z0-9]+$/u.test(home) ||
    env.TMPDIR !== join(home, "tmp") ||
    dirname(dir) !== env.TMPDIR ||
    !/^overseer-desktop-eval-[a-zA-Z0-9]+$/u.test(basename(dir)) ||
    trace !== join(dir, "trace.jsonl") ||
    ![home, env.TMPDIR, dir, join(home, ".overseer")].every(privateDirectory) ||
    env.OVERSEER_DATABASE !== join(home, ".overseer/eval.sqlite") ||
    env.OVERSEER_OPERATOR_DRIVER !== "brain" ||
    env.OVERSEER_BRAIN_MODEL !== model ||
    env.OVERSEER_FIREWORKS_KEY_FILE !== join(home, ".overseer", arm + ".key") ||
    env.OVERSEER_BRAIN_BASE_URL ||
    env.OVERSEER_BRAIN_CREDENTIALS ||
    Object.keys(env).some(
      (key) => key.startsWith("OVERSEER_HINDSIGHT_") || key.startsWith("OVERSEER_LEARNING_"),
    )
  )
    throw new Error("Desktop evaluation requires the isolated synthetic harness");
  const metered = desktopMeter(provider, join(dir, "provider-requests.jsonl"), {
    syntheticTools: true,
  });
  let ordinal = 0;
  const tasks = new WeakMap<object, number>();
  return {
    arm: arm as Arm,
    responses: arm === "terra" ? terraResponses : undefined,
    provider,
    model,
    forStep:
      (
        task: object,
        wireStep: number,
        callback: (record: DesktopAdapterRecord, index: number) => void,
      ) =>
      (body: string, send: () => Promise<Response>, signal?: AbortSignal) =>
        metered(body, send, signal, (record, index) => {
          const taskOrdinal = tasks.get(task) ?? ++ordinal;
          tasks.set(task, taskOrdinal);
          record({ taskOrdinal, wireStep });
          callback(record, index);
        }),
  };
}

const sysctl = (key: string) =>
  execFileSync("/usr/sbin/sysctl", ["-n", key], { encoding: "utf8" }).trim();

/** Linked into the evaluation helper only. A copy running outside the VM cannot activate it. */
export function guestExperiment() {
  return desktopExperiment(process.env, () => {
    return (
      process.platform === "darwin" &&
      sysctl("hw.model").startsWith("VirtualMac") &&
      sysctl("kern.hv_vmm_present") === "1"
    );
  });
}
