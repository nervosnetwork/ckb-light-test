#!/bin/sh
# Consumers already check out the fixture configs. Ship only the selected executable.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
target=${1:?expected ckb, rocksdb or sqlite}
out=${2:?expected artifact directory}
case "$target" in
  ckb)           bin=ckbDevWithIndexAndLightClient/ckb/target/release/ckb ;;
  rocksdb|sqlite) bin=ckbDevWithIndexAndLightClient/ckb-light-client/target/release/ckb-light-client ;;
  *) echo "unknown target: $target" >&2; exit 2 ;;
esac
mkdir -p "$out"
runtime="$root/tmp/startBlockchain"
"$runtime/$bin" --version
tar -cf "$out/$target.tar" -C "$runtime" "$bin"
(cd "$out" && sha256sum "$target.tar" > "$target.sha256")
