#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
: "${SIM_HOME:?Set SIM_HOME to a private absolute path outside the repository}"
case "$SIM_HOME" in /*) ;; *) echo "Use an absolute SIM_HOME" >&2; exit 2;; esac
export HOME="$SIM_HOME/home" TMPDIR="$SIM_HOME/tmp/" XDG_CACHE_HOME="$SIM_HOME/cache"
export OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=2 VECLIB_MAXIMUM_THREADS=2 MKL_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1
mkdir -p "$HOME" "$TMPDIR" "$XDG_CACHE_HOME"
script=scene.py
case "${1-}" in
  reference|ordinary) script="$1.py"; shift ;;
esac
exec nice -n 15 blender -b --factory-startup --disable-autoexec -t 2 --python-exit-code 1 --python "$script" -- "$@"
