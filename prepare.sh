#!/bin/sh
set -eu
mkdir -p tmp
cd tmp
git clone https://github.com/gpBlockchain/startBlockchain.git
cd startBlockchain
# Same reviewed fixture revision as the dev-node build.
git checkout --detach e7e98c5cfe73a7e53ed6a973c3509f1d8a0e6645
cd ckbLightClient

# The bundled RocksDB headers use uint64_t without including <cstdint>.
# Stop on a compilation failure instead of running Mocha against a closed port.
CXXFLAGS="${CXXFLAGS:+$CXXFLAGS }-include cstdint" sh -e prepare.sh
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
