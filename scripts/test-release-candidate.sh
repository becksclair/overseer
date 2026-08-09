#!/usr/bin/env bash
set -Eeuo pipefail

project_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd -- "$project_root"
bun test scripts/release-candidate-contract.test.ts scripts/immutable-release-artifact.test.ts
bun run scripts/disposable-immutable-release-test.ts
