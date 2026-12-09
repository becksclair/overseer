# Release tasks

When asked to release Overseer, follow [Publishing Overseer to Vesper](docs/vesper-updates.md). Use **Choose the version** to set the root package version, commit it and tag that commit. From the clean tagged checkout on Svartal, publish both apps with `bun run release:publish vX.Y.Z`.

# Development conventions

- Put voice persona edits in their own commit so changes to how Kate sounds are easy to review. When fixing a specific voice mannerism, scope the edit tightly and verify desired nonverbal pause cues (e.g., humming and playful sounds) do not regress.
- Keep interactive rendered HTML theme-aware across desktop and Android light and dark modes, including native form controls (use the shared palette in `packages/ui/src/theme.css`).
