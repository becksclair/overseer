/** Seed an invented statement from stdin without opening an owner session. */
import {
  collectiveSettings,
  CollectiveMemory,
  type CollectiveFetch,
} from "../apps/control/src/hindsight-collective.ts";

type Settings = NonNullable<ReturnType<typeof collectiveSettings>>;

// The bank name is an alias. The verified peer and scope choose the physical bank.
export function testMemory(settings: Settings, transport?: CollectiveFetch) {
  if (settings.profile !== "development" || settings.peer !== "kate-dev")
    throw new Error("Scripted checks require kate-dev.");
  return new CollectiveMemory(settings, transport);
}

export async function seedTestMemory(
  env: NodeJS.ProcessEnv,
  persona: string,
  role: string,
  text: string,
  transport?: CollectiveFetch,
) {
  const settings = collectiveSettings(env, "development");
  if (!settings?.capture)
    throw new Error("Set the six OVERSEER_HINDSIGHT_DEV_* settings for kate-dev.");
  if (
    !["Kate", "Marta", "Renata"].includes(persona) ||
    (role !== "user" && role !== "assistant") ||
    !text.trim()
  )
    throw new Error("Pass a persona and user or assistant, with the invented statement on stdin.");
  const memory = testMemory(settings, transport);
  const id = "fixture-" + crypto.randomUUID();
  try {
    await memory.verifyAccess();
    await memory.retain(
      id,
      { content: text },
      {
        persona,
        captureRole: role,
        session: id,
        occurredAt: new Date().toISOString(),
        canDispatch: () => true,
      },
    );
    return memory.documentId(id);
  } finally {
    await memory.close();
  }
}

if (import.meta.main) {
  const [, , persona = "", role = ""] = process.argv;
  console.log(
    "Saved in kate-dev",
    await seedTestMemory(process.env, persona, role, await Bun.stdin.text()),
  );
}
