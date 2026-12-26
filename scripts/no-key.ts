/**
 * Preloaded for every `bun` run in this checkout (`bunfig.toml`).
 *
 * Bun reads the checkout's `.env` into the environment by itself, past whatever a script does to
 * find its key. So a script that does not say what it is for, in `OVERSEER_VOICE_PURPOSE`, starts
 * with none of the keys that cost money. What is not a script keeps them, as a server run from the
 * checkout does.
 */
import { sep } from "node:path";

if (!process.env.OVERSEER_VOICE_PURPOSE && Bun.main.startsWith(import.meta.dir + sep))
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "FIREWORKS_API_KEY"])
    delete process.env[name];
