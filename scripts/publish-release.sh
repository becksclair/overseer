#!/bin/sh
set -eu
mkdir -p dist
if [ "$(uname -s)" = Linux ]; then
  if [ -x /usr/lib/jvm/java-21-openjdk/bin/java ]; then
    export MISE_JAVA_VERSION="${MISE_JAVA_VERSION:-path:/usr/lib/jvm/java-21-openjdk}"
  fi
  exec flock -n dist/.publish.lock bun run scripts/publish-release.ts "$@"
fi
exec lockf -k -t 0 dist/.publish.lock bun run scripts/publish-release.ts "$@"
