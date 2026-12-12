#!/usr/bin/env bash
# Build and test in a disposable container; the checkout stays read-only.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WRITE_ARTIFACTS=0
case "${1:-}" in
  '') ;;
  --write-artifacts) WRITE_ARTIFACTS=1 ;;
  *) echo "usage: bash scripts/check.sh [--write-artifacts]" >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then
  echo "usage: bash scripts/check.sh [--write-artifacts]" >&2
  exit 2
fi

CHECKOUT="${DSH_CHECKOUT:-}"
if [ -z "$CHECKOUT" ]; then
  for candidate in "$HOME/dsh-harness" "$HOME/dsh" "$HOME/.dsh/dsh-harness" "$HOME/Git/github/deepseek-harness" "$HOME/Git/github/dsh"; do
    if [ -d "$candidate/packages" ]; then CHECKOUT="$candidate"; break; fi
  done
fi
if [ -z "$CHECKOUT" ] || [ ! -x "$CHECKOUT/node_modules/.bin/tsc" ] || [ ! -x "$CHECKOUT/node_modules/.bin/tsdown" ]; then
  echo "check: set DSH_CHECKOUT to a source checkout with tsc and tsdown installed" >&2
  exit 1
fi
CHECKOUT="$(cd "$CHECKOUT" && pwd -P)"
RUNTIME="${DSH_RUNTIME:-$(npm root -g)/@deepseek-ai/dsh}"
if [ ! -f "$RUNTIME/package.json" ]; then
  echo "check: set DSH_RUNTIME to the installed @deepseek-ai/dsh package directory" >&2
  exit 1
fi
RUNTIME="$(cd "$RUNTIME" && pwd -P)"
RUNTIME_MODULES="$(dirname "$(dirname "$RUNTIME")")"
docker version --format '{{.Server.Version}}' >/dev/null

mounts=(
  --mount "type=bind,src=$ROOT,dst=/repo,readonly"
  --mount "type=bind,src=$CHECKOUT,dst=$CHECKOUT,readonly"
  --mount "type=bind,src=$RUNTIME_MODULES,dst=$RUNTIME_MODULES,readonly"
  --mount "type=bind,src=$RUNTIME,dst=/usr/local/lib/node_modules/@deepseek-ai/dsh,readonly"
)
if [ "$WRITE_ARTIFACTS" -eq 1 ]; then
  mkdir -p "$ROOT/lib"
  mounts+=(--mount "type=bind,src=$ROOT/lib,dst=/artifacts")
fi

docker run --rm --network none "${mounts[@]}" \
  -e "DSH_CHECKOUT=$CHECKOUT" -e "DSH_RUNTIME=$RUNTIME" \
  -e DSH_HOME=/tmp/dsh-check-home \
  -e "WRITE_ARTIFACTS=$WRITE_ARTIFACTS" \
  -e "OUTPUT_UID=$(id -u)" -e "OUTPUT_GID=$(id -g)" \
  -w /work "${DSH_CHECK_IMAGE:-node:24-slim}" bash -euo pipefail -c '
    cp -a /repo/. /work/
    rm -rf /work/.git /work/node_modules
    npm run build:all
    "$DSH_CHECKOUT/node_modules/.bin/tsc" -p tsconfig.json --noEmit
    npm test
    if [ "$WRITE_ARTIFACTS" -eq 1 ]; then
      cp -a /work/lib/. /artifacts/
      chown -R "$OUTPUT_UID:$OUTPUT_GID" /artifacts
    fi
  '
