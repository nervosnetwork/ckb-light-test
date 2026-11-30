#!/bin/sh
# Build exactly one product; kept common to local setup and Actions producers.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
fixture="$root/tmp/startBlockchain"
base="$fixture/ckbDevWithIndexAndLightClient"
. "$root/scripts/ci/node-sources.sh"

case "${1:-}" in
  ckb)
    checkout_fixture "$fixture"
    checkout_at "$base/ckb" https://github.com/nervosnetwork/ckb.git "${CKB_REF:-13adbb869278662c5b79a0d62c066281451f5e3e}"
    cd "$base/ckb"
    make build
    ;;
  rocksdb|sqlite|browser)
    resolve_light_client "$root"
    checkout_at "$base/ckb-light-client" "$light_repo" "$light_commit"
    case "$1" in
      rocksdb|sqlite) build_native_light_client "$base/ckb-light-client" "$1" ;;
      browser)
        cd "$base/ckb-light-client"
        rustup target add wasm32-unknown-unknown
        cargo install --locked wasm-pack --version 0.15.0
        make build-wasm
        test -s wasm/light-client-js/dist/index.js
        ;;
    esac
    ;;
  *) echo "usage: $0 ckb|rocksdb|sqlite|browser" >&2; exit 2 ;;
esac
