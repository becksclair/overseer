# Operator Learning Skill & History CLIs

`scripts/operator-learning-skill.ts`, `scripts/operator-learning-history.ts`, and `scripts/operator-learning-install.ts` manage learned skills in `.agents/skills/`, archived skills in `.overseer-skill-archive/`, recorded revisions in `.overseer-learning/revisions/`, and review checkpoints in `.overseer-learning/reviewed.sqlite`.

## Isolation & Production Authority

- When run from source, **all commands** (`read`, `write`, maintenance, `history`, and `install`) target an **isolated learning profile by default** (`dev`, or `OVERSEER_LEARNING_PROFILE`) under `~/.overseer/learning-profiles/<profile>/workspace` (or `--profile-root <abs-dir>` / `OVERSEER_LEARNING_PROFILE_ROOT`).
- In isolated source mode, ambient production variables (`OVERSEER_T3_WORKSPACE`, `OVERSEER_LEARNING_STATE`, `OVERSEER_DATABASE`, `OVERSEER_PROJECT_DIR`, `OVERSEER_T3_CREDENTIAL`) are ignored, symlink aliases are rejected, and `operator-learning-history.ts` runs local-only with no T3 credential reads or connections.
- Owner-deployed bundles installed via `operator-learning-install.ts` (`.overseer-learning/skill.js` and `.overseer-learning/history.js`) carry baked trusted paths and preserve scheduled-review behavior for `read`, `write`, `next`, and `done`. Maintenance subcommands (`archive`, `restore`, `rollback`, etc.) still require `--production-owner` for production.
- Explicit production operations from source require `--production-owner` (cannot be combined with `--profile-root` or a non-production `--profile`). Reinstalling with `--production-owner --workspace <dir> --database <file>` keeps existing paths and never overwrites user-owned skill edits.
- Bundled skills (`kate-learn`, `music-playback`), hand-authored skills without `metadata.author: kate-learning`, symlinked skills, hardlinked files, and case aliases are always protected.

## Commands

Run directly with `bun`:

```sh
# Inspect active or archived skills (isolated `dev` profile by default)
bun scripts/operator-learning-skill.ts list
bun scripts/operator-learning-skill.ts archived
bun scripts/operator-learning-skill.ts inspect <name>
bun scripts/operator-learning-skill.ts read <name>
bun scripts/operator-learning-skill.ts write <name> <file> --expect <sha256|absent>

# Inspect revision history or read a specific earlier revision
bun scripts/operator-learning-skill.ts revisions <name>
bun scripts/operator-learning-skill.ts revision <name> --previous
bun scripts/operator-learning-skill.ts revision <name> --revision <n>
bun scripts/operator-learning-skill.ts revision <name> --sha256 <sha256>

# Roll back an active learned skill (requires current sha256 from `inspect`)
bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> --previous
bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> --revision <n>
bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> --sha256 <sha256>

# Archive and restore learned skills (preserves both directories on collision)
bun scripts/operator-learning-skill.ts archive <name> [--expect <sha256>]
bun scripts/operator-learning-skill.ts restore <name> [--expect <sha256>]

# Isolated history review (local-only, no T3 access) and isolated bundle install
bun scripts/operator-learning-history.ts next [--database <abs-path>]
bun scripts/operator-learning-history.ts done <sourceRef> [--wrote <skill>@<sha256> | --skipped]
bun scripts/operator-learning-install.ts [--profile <name>] [--profile-root <abs-dir>]
```

### Selecting a Profile or Production

```sh
# Named isolated profile under an explicit absolute base directory
bun scripts/operator-learning-skill.ts list --profile stage3-test --profile-root /tmp/overseer-profiles

# Explicit production owner maintenance or rollback reinstall
bun scripts/operator-learning-skill.ts list --production-owner
bun scripts/operator-learning-skill.ts revisions <name> --production-owner
bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> --previous --production-owner
bun scripts/operator-learning-skill.ts archive <name> --expect <sha256> --production-owner
bun scripts/operator-learning-skill.ts restore <name> --expect <sha256> --production-owner
bun scripts/operator-learning-history.ts next --local --production-owner
bun scripts/operator-learning-install.ts --production-owner [--workspace <abs-dir>] [--database <abs-path>]
```
