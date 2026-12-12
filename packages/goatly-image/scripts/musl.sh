#!/bin/sh
# Builds the musl addon of @goatly/image in an Alpine container (node:24-alpine, musl 1.2.5 or
# later as sharp's libvips needs), from the repository's root, which the container mounts as its
# working directory. Not published with the package. CI and the Publish workflow run it with
# `docker run` rather than as a job container: GitHub's JavaScript actions don't run in Alpine
# containers on arm64.
#
# TARGET names the addon (linux-x64-musl or linux-arm64-musl).
#
#   sh packages/goatly-image/scripts/musl.sh release   the Publish workflow: installs the package's
#                                                      dependencies (no install scripts), builds the
#                                                      addon, checks it (scripts/prebuilt.mjs smoke)
#   sh packages/goatly-image/scripts/musl.sh test      CI: the same with every dependency and the
#                                                      build, then the image tests ($CHANGED); with
#                                                      BUILT=cached, the addon in native/ is one CI
#                                                      built earlier from the same sources: it is
#                                                      checked and tested, not built
set -eu

mode=${1:-}
: "${TARGET:?TARGET: linux-x64-musl or linux-arm64-musl}"
case "$mode" in
  release | test) ;;
  *)
    echo "usage: sh packages/goatly-image/scripts/musl.sh release | test" >&2
    exit 1
    ;;
esac

build=true
if [ "$mode" = test ] && [ "${BUILT:-}" = cached ]; then build=false; fi

# git for `vitest --changed`; to build, a C toolchain for the Rust build (cc, musl-dev) and curl
# for rustup
if [ "$build" = true ]; then
  apk add --no-cache build-base curl git
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  . "$HOME/.cargo/env"
else
  apk add --no-cache git
fi

# the pnpm of packageManager in package.json
npm install --global "$(node -p 'require("./package.json").packageManager')"
# (the checkout belongs to the runner's user, not to root)
git config --global --add safe.directory "$PWD"

if [ "$mode" = release ]; then
  pnpm install --frozen-lockfile --ignore-scripts --filter @goatly/image
else
  pnpm install --frozen-lockfile
  pnpm build
fi
if [ "$build" = true ]; then
  node packages/goatly-image/scripts/build-native.mjs -- --locked
fi
node packages/goatly-image/scripts/prebuilt.mjs smoke "goatly-image.$TARGET.node"
if [ "$mode" = test ]; then
  # shellcheck disable=SC2086 # CHANGED is empty or `--changed origin/<base>`
  pnpm vitest run packages/goatly-image ${CHANGED:-}
fi
