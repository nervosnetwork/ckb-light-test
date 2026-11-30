# Source helpers for the local and Actions builds; no npm install or shell evaluation of .env.
# Read just the selected key as data. An explicit nonempty override wins.
env_setting() {
  awk -v key="$2" '
    $0 ~ "^[[:blank:]]*" key "[[:blank:]]*=" {
      sub(/^[^=]*=[[:blank:]]*/, ""); sub(/\r$/, "")
      sub(/[[:blank:]]+#.*$/, ""); sub(/[[:blank:]]+$/, "")
      q = substr($0, 1, 1)
      if ((q == "\"" || q == "\047") && substr($0, length, 1) == q) print substr($0, 2, length-2)
      else print
    }' "$1/.env"
}

resolve_light_client() {
  light_repo=${CKB_LIGHT_CLIENT_URL:-$(env_setting "$1" CKB_LIGHT_CLIENT_URL)}
  light_ref=${CKB_LIGHT_CLIENT_BRANCH:-$(env_setting "$1" CKB_LIGHT_CLIENT_BRANCH)}
  : "${light_repo:?set CKB_LIGHT_CLIENT_URL in .env}" "${light_ref:?set CKB_LIGHT_CLIENT_BRANCH in .env}"
  light_commit=$(sh "$1/scripts/ci/resolve-commit.sh" "$light_repo" "$light_ref") || {
    echo "Could not resolve the configured light client revision: $light_ref" >&2; return 1
  }
  printf 'Light client: %s @ %s -> %s\n' "$light_repo" "$light_ref" "$light_commit" >&2
}

# Never reset a user's dirty checkout. Only switch revisions after a successful fetch.
checkout_at() (
  directory=$1 url=$2 revision=$3
  case "$revision" in ''|-*) echo "invalid git revision: $revision" >&2; exit 2;; esac
  case "$url" in https://*) ;; *) echo "expected an HTTPS source URL" >&2; exit 2;; esac
  if [ ! -e "$directory/.git" ]; then
    # Git leaves an empty directory for an uninitialized WASM submodule.
    if [ -e "$directory" ] && { [ ! -d "$directory" ] || [ -n "$(ls -A "$directory")" ]; }; then
      echo "nonempty non-Git path already exists: $directory" >&2; exit 1
    fi
    mkdir -p "$directory"
    git -C "$directory" init -q
    git -C "$directory" remote add origin "$url"
  fi
  current=$(git -C "$directory" rev-parse --verify HEAD 2>/dev/null || true)
  if [ -n "$current" ] && ! git -C "$directory" diff --quiet HEAD --; then
    echo "local changes in $directory; keep them and select a clean build directory" >&2; exit 1
  fi
  # A local SHA alone does not establish that the selected fork contains it.
  verified=$(git -C "$directory" config --local --get ckb-test.source || :)
  if [ "$current" != "$revision" ] || [ "$verified" != "$url $current" ]; then
    git -C "$directory" fetch --no-tags --depth=1 "$url" "$revision" || exit 1
    wanted=$(git -C "$directory" rev-parse 'FETCH_HEAD^{commit}')
    git -C "$directory" -c advice.detachedHead=false checkout -q --detach "$wanted"
    git -C "$directory" config --local ckb-test.source "$url $wanted"
  fi
  printf '%s: %s\n' "$directory" "$(git -C "$directory" rev-parse HEAD)"
)

checkout_fixture() {
  checkout_at "$1" https://github.com/gpBlockchain/startBlockchain.git e7e98c5cfe73a7e53ed6a973c3509f1d8a0e6645
}

build_native_light_client() (
  cd "$1"
  case "$2" in
    rocksdb) cargo build --locked --release -p ckb-light-client ;;
    sqlite)  cargo build --locked --release -p ckb-light-client --no-default-features --features sqlite ;;
    *) echo "unknown native backend: $2" >&2; exit 2 ;;
  esac
)
