# Release tasks

When asked to release Overseer, follow [Publishing Overseer to Vesper](docs/vesper-updates.md). Use **Choose the version** to set the root package version, commit it and tag that commit. From the clean tagged checkout on Svartal, publish both apps with `bun run release:publish vX.Y.Z`.
