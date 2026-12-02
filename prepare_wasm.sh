#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$root/scripts/ci/node-sources.sh"
resolve_light_client "$root"
git -C "$root" submodule update --init -- ckb-light-wasm-demo
cd "$root/ckb-light-wasm-demo"
checkout_at "$PWD/ckb-light-client" "$light_repo" "$light_commit"
# The pinned demo deletes and re-clones this directory if the URL is set.
# Build the checkout above, including for forks with a different basename.
CKB_LIGHT_CLIENT_URL= bash -e build.sh
