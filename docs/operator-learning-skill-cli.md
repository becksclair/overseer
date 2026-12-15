# Operator Learning Skill Maintenance CLI

`scripts/operator-learning-skill.ts` manages learned workflow skills in `.agents/skills/`, archived skills in `.overseer-skill-archive/`, and recorded revisions in `.overseer-learning/revisions/`.

## Isolation & Production Authority

- Maintenance commands run against an **isolated learning profile by default** (`dev`, or `OVERSEER_LEARNING_PROFILE`) under `~/.overseer/learning-profiles/<profile>/workspace` (or `--profile-root <abs-dir>` / `OVERSEER_LEARNING_PROFILE_ROOT`).
- Ambient production environment variables (`OVERSEER_T3_WORKSPACE`, `OVERSEER_LEARNING_STATE`) are ignored in isolated mode, and symlink aliases are rejected.
- Production maintenance requires explicit owner authority via `--production-owner` (cannot be combined with `--profile-root` or a non-production `--profile`).
- Bundled skills (`kate-learn`, `music-playback`), hand-authored skills without `metadata.author: kate-learning`, symlinked skills, hardlinked files, and case aliases are always protected.
- Existing scheduled-review commands (`read`, `write`) remain unchanged.

## Commands

Run directly with `bun`:

```sh
# Inspect active or archived skills (isolated `dev` profile by default)
bun scripts/operator-learning-skill.ts list
bun scripts/operator-learning-skill.ts archived
bun scripts/operator-learning-skill.ts inspect <name>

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
```

### Selecting a Profile or Production

```sh
# Named isolated profile under an explicit absolute base directory
bun scripts/operator-learning-skill.ts list --profile stage3-test --profile-root /tmp/overseer-profiles

# Explicit production owner maintenance
bun scripts/operator-learning-skill.ts list --production-owner
bun scripts/operator-learning-skill.ts revisions <name> --production-owner
bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> --previous --production-owner
bun scripts/operator-learning-skill.ts archive <name> --expect <sha256> --production-owner
bun scripts/operator-learning-skill.ts restore <name> --expect <sha256> --production-owner
```
