#!/bin/sh
# Own only this fixture's two processes. Never kill by executable name or port.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
base=$root/tmp/startBlockchain/ckbDevWithIndexAndLightClient
configs=$root/fixtures/dev
full=$base/ckb/target/release
light=$base/ckb-light-client/target/release
rpc() {
  curl -fsS --max-time 2 -H 'Content-Type: application/json' \
    --data "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"$2\",\"params\":[]}" "http://127.0.0.1:$1/"
}
wait_rpc() {
  for attempt in $(seq 1 60); do
    if result=$(rpc "$1" "$2" 2>/dev/null | jq -er "$3") && [ -n "$result" ]; then printf '%s\n' "$result"; return; fi
    kill -0 "$4" 2>/dev/null || break
    sleep 1
  done
  echo "Timed out starting $2 on port $1" >&2; tail -n 30 "$5" >&2; return 1
}
idle_port() {
  if rpc "$1" get_tip_header >/dev/null 2>&1; then echo "RPC port $1 is already in use; stop that fixture first" >&2; exit 1; fi
}
owned_node() {
  # Native ps starts with the executable. An emulated Linux runner prepends
  # its binfmt interpreter (and may repeat argv[0]); match only this binary.
  case $(ps -ww -p "$1" -o args= 2>/dev/null || :) in
    "$2 run "*|/usr/bin/qemu-*" $2 run "*) return 0;;
    *) return 1;;
  esac
}
stop_owned() {
  bin=$1; file=$bin.pid
  [ -s "$file" ] || return 0
  read -r pid < "$file"
  case "$pid" in ''|*[!0-9]*) echo "Invalid PID in $file" >&2; return 1;; esac
  if owned_node "$pid" "$bin"; then
    kill "$pid"
    for attempt in $(seq 1 60); do owned_node "$pid" "$bin" || break; sleep 1; done
    if owned_node "$pid" "$bin"; then echo "Timed out stopping $bin (pid $pid)" >&2; return 1; fi
  fi
  rm -f "$file"
}
start_light() {
  idle_port 9000
  (cd "$light" && exec env RUST_LOG=info,ckb_light_client=debug "$light/ckb-light-client" run --config-file config.toml) </dev/null >"$light/node.log" 2>&1 &
  pid=$!; echo "$pid" > "$light/ckb-light-client.pid"
  wait_rpc 9000 get_tip_header '.result.hash' "$pid" "$light/node.log" >/dev/null
}
start_full() {
  idle_port 8114; idle_port 9000
  if [ ! -d "$full/dev" ]; then "$full/ckb" init --chain dev -C "$full/dev"; fi
  cp "$configs/ckb.toml" "$configs/ckb-miner.toml" "$full/dev/"
  (cd "$full" && exec "$full/ckb" run -C dev) </dev/null >"$full/dev.log" 2>&1 &
  pid=$!; echo "$pid" > "$full/ckb.pid"
  node_id=$(wait_rpc 8114 local_node_info '.result.node_id' "$pid" "$full/dev.log")
}
configure_light() {
  case "$1" in ''|*[!a-zA-Z0-9]*) echo "Invalid dev bootnode ID" >&2; return 1;; esac
  sed "s/need-replace-boot-node-id/$1/" "$configs/ckb-light-client.toml" > "$light/config.toml"
}
snapshot() {
  printf 'full tip: '; rpc 8114 get_tip_header | jq -c '.result | {number,hash}'
  printf 'full indexer: '; rpc 8114 get_indexer_tip | jq -c '.result'
  printf 'light tip: '; rpc 9000 get_tip_header | jq -c '.result | {number,hash}'
  printf 'light scripts: '; rpc 9000 get_scripts | jq -c '.result'
  printf 'light peers: '; rpc 9000 get_peers | jq -c '[.result[]? | {node_id, proved:(.sync_state.proved_best_known_header|{number,hash}), requested:(.sync_state.requested_best_known_header|{number,hash})}]'
}
case ${1:-} in
  status) snapshot;;
  start) start_full; configure_light "$node_id"; start_light;;
  start-full) start_full;;
  start-light) configure_light "${2:?missing dev bootnode ID}"; start_light;;
  stop) stop_owned "$light/ckb-light-client"; stop_owned "$full/ckb";;
  reset) stop_owned "$light/ckb-light-client"; stop_owned "$full/ckb"; idle_port 9000; idle_port 8114; rm -rf "$light/data" "$full/dev";;
  restart-light) stop_owned "$light/ckb-light-client"; idle_port 9000; rm -rf "$light/data"; start_light;;
  *) echo "usage: $0 start|start-full|start-light NODE_ID|stop|status|reset|restart-light" >&2; exit 2;;
esac
