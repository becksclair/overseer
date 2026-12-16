# Release tasks

When asked to release Overseer, follow [Publishing Overseer to Vesper](docs/vesper-updates.md). Use **Choose the version** to set the root package version, commit it and tag that commit. From the clean tagged checkout on Svartal, publish both apps with `bun run release:publish vX.Y.Z`.

# Development conventions

**Never silently discard useful information because someone picked a convenient number.**

**Establish reliability during development. Trust verified tool outcomes at runtime. Require additional verification only when new information, uncertainty or changed circumstances warrant it.**

- Put voice persona edits in their own commit so changes to how Kate sounds are easy to review. When fixing a specific voice mannerism, scope the edit tightly and verify desired nonverbal pause cues (e.g., humming and playful sounds) do not regress.
- Keep interactive rendered HTML theme-aware across desktop and Android light and dark modes, including native form controls (use the shared palette in `packages/ui/src/theme.css`).

For interactive macOS desktop QA, run `mise run desktop:qa`. Use the worktree’s sky-box lease for manual checks and recording, then release it after the batch. The fixture uses a temporary session ledger and profile.
