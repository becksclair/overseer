#!/bin/sh
set -eu
mkdir -p dist
if [ "$(uname -s)" = Linux ]; then
  if [ -x /usr/lib/jvm/java-21-openjdk/bin/java ]; then
    export MISE_JAVA_VERSION="${MISE_JAVA_VERSION:-path:/usr/lib/jvm/java-21-openjdk}"
  fi
  set -- flock -n -E 75 dist/.publish.lock bun run scripts/publish-release.ts "$@"
else
  set -- lockf -ks -t 0 dist/.publish.lock bun run scripts/publish-release.ts "$@"
fi

# lockf reports contention as EX_TEMPFAIL. Use the same status for flock.
"$@" && exit 0
status=$?
if [ "$status" -eq 75 ]; then
  echo "Another publish holds the release lock." >&2
fi
exit "$status"
