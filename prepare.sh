#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$root/scripts/ci/node-sources.sh"
resolve_light_client "$root"
fixture="$root/tmp/startBlockchain"
checkout_fixture "$fixture"
cd "$fixture/ckbLightClient"
checkout_at "$PWD/ckb-light-client" "$light_repo" "$light_commit"

# The bundled RocksDB headers use uint64_t without including <cstdint>.
backend=rocksdb
if [ -n "${RUSQLITE:-}" ]; then backend=sqlite; fi
CXXFLAGS="${CXXFLAGS:+$CXXFLAGS }-include cstdint" build_native_light_client "$PWD/ckb-light-client" "$backend"
cp config.toml ckb-light-client/target/release/
test -x ckb-light-client/target/release/ckb-light-client
sh -e start.sh
for attempt in $(seq 1 60); do
  if curl -fsS --max-time 2 -H 'Content-Type: application/json' \
      --data '{"id":1,"jsonrpc":"2.0","method":"get_tip_header","params":[]}' \
      http://127.0.0.1:9000/ | jq -e '.result.hash' >/dev/null; then
    echo 'Testnet light client RPC is ready'
    exit 0
  fi
  sleep 1
done
tail -n 80 ckb-light-client/target/release/node.log >&2
echo 'Timed out waiting for testnet light-client get_tip_header' >&2
exit 1
