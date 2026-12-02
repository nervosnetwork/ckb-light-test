#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
src="$root/tmp/startBlockchain/ckbLightClient/ckb-light-client"
release="$src/target/release"
mode=${1:---build-and-start}
case "$#:$mode" in 0:--build-and-start|1:--build-and-start|1:--build-only|1:--start-only) ;;
  *) echo "usage: $0 [--build-only|--start-only|--build-and-start]" >&2; exit 2 ;;
esac

if [ "$mode" != --start-only ]; then
  . "$root/scripts/ci/node-sources.sh"
  resolve_light_client "$root"
  checkout_at "$src" "$light_repo" "$light_commit"
  backend=rocksdb
  if [ -n "${RUSQLITE:-}" ]; then backend=sqlite; fi
  # Old RocksDB headers use uint64_t without including <cstdint>.
  CXXFLAGS="${CXXFLAGS:+$CXXFLAGS }-include cstdint" build_native_light_client "$src" "$backend"
fi
test -x "$release/ckb-light-client"
[ "$mode" != --build-only ] || exit 0

cd "$release"
# Do not mistake an already running server for the binary selected above.
if curl -s --max-time 2 -o /dev/null http://127.0.0.1:9000/; then
  echo 'RPC port 9000 is already in use; stop the previous fixture first' >&2; exit 1
fi
cp "$root/fixtures/testnet/ckb-light-client.toml" config.toml
RUST_LOG=info,ckb_light_client=trace ./ckb-light-client run --config-file config.toml </dev/null >node.log 2>&1 &
pid=$!
for attempt in $(seq 1 60); do
  if kill -0 "$pid" 2>/dev/null; then
    if curl -fsS --max-time 2 -H 'Content-Type: application/json' \
        --data '{"id":1,"jsonrpc":"2.0","method":"get_tip_header","params":[]}' \
        http://127.0.0.1:9000/ | jq -e '.result.hash' >/dev/null; then
      echo "Testnet light client RPC is ready (PID $pid)"
      exit 0
    fi
  else
    break
  fi
  sleep 1
done
kill "$pid" 2>/dev/null || :
tail -n 80 node.log >&2
echo 'Testnet light-client RPC did not become ready' >&2
exit 1
