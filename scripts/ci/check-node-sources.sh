#!/bin/sh
# Offline contract for .env selection. Real Git refs in two temporary repositories.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' 0
unset CKB_LIGHT_CLIENT_URL CKB_LIGHT_CLIENT_BRANCH
export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
. "$root/scripts/ci/node-sources.sh"

upstream=https://source.test/team/light.git
fork=https://source.test/fork/renamed.git
for repo in upstream fork; do
  git init -q -b develop "$tmp/$repo"
  git -C "$tmp/$repo" -c user.name=CI -c user.email=ci@example.test commit --allow-empty -qm "$repo"
done
git config --global url."file://$tmp/upstream".insteadOf "$upstream"
git config --global url."file://$tmp/fork".insteadOf "$fork"
git -C "$tmp/upstream" -c user.name=CI -c user.email=ci@example.test tag -a v1 -m baseline
baseline=$(git -C "$tmp/upstream" rev-parse HEAD)
git -C "$tmp/upstream" -c user.name=CI -c user.email=ci@example.test commit --allow-empty -qm next
latest=$(git -C "$tmp/upstream" rev-parse HEAD)
fork_tip=$(git -C "$tmp/fork" rev-parse HEAD)

mkdir "$tmp/config"
ln -s "$root/scripts" "$tmp/config/scripts"
printf 'CKB_LIGHT_CLIENT_URL="%s"\r\nCKB_LIGHT_CLIENT_BRANCH=develop # default ref\r\n' "$upstream" > "$tmp/config/.env"
cd "$tmp"  # paths must not depend on calling from the repository root
check_source() (
  CKB_LIGHT_CLIENT_URL=$1
  CKB_LIGHT_CLIENT_BRANCH=$2
  shift 2
  resolve_light_client "$tmp/config"
  [ "$light_repo" = "$1" ] && [ "$light_ref" = "$2" ] && [ "$light_commit" = "$3" ] || exit 1
  checkout_at "$tmp/build/ckb-light-client" "$light_repo" "$light_commit"
  [ "$(git -C "$tmp/build/ckb-light-client" rev-parse HEAD)" = "$3" ]
)
check_source '' '' "$upstream" develop "$latest"
check_source '' v1 "$upstream" v1 "$baseline"
check_source "$fork" '' "$fork" develop "$fork_tip"
check_source "$upstream" "$baseline" "$upstream" "$baseline" "$baseline"
# Editing the file should also select the fork and previous version without any overrides.
printf 'CKB_LIGHT_CLIENT_URL=%s\nCKB_LIGHT_CLIENT_BRANCH=v1\n' "$upstream" > "$tmp/config/.env"
check_source '' '' "$upstream" v1 "$baseline"
printf 'CKB_LIGHT_CLIENT_URL=%s\nCKB_LIGHT_CLIENT_BRANCH=develop\n' "$fork" > "$tmp/config/.env"
check_source '' '' "$fork" develop "$fork_tip"
if CKB_LIGHT_CLIENT_BRANCH=missing sh -ec '. "$1/scripts/ci/node-sources.sh"; resolve_light_client "$2"' sh "$root" "$tmp/config"; then
  echo 'An unknown ref unexpectedly succeeded' >&2; exit 1
fi
if checkout_at "$tmp/build/ckb-light-client" "$upstream" "$fork_tip" 2>/dev/null; then
  echo 'A cached fork-only SHA was accepted for the wrong source' >&2; exit 1
fi
printf 'Source selection passed: .env, empty inputs, ref/URL overrides, tag, SHA, missing ref and wrong-repo SHA.\n'
