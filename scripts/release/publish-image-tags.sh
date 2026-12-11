#!/usr/bin/env bash
# Check immutable aliases before GitHub publication. Afterwards, point tags at the attested index.
set -euo pipefail
shopt -s inherit_errexit

mode=$1
image=$2
digest=$3
shift 3
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1

resolve() {
  local ref="$image:$1" result
  if result="$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' 2>&1)"; then
    jq -er '.digest | select(test("^sha256:[0-9a-f]{64}$"))' <<<"$result"
  elif [[ "$result" != *"$ref: not found"* ]]; then
    echo "$result" >&2
    return 1
  fi
}

version_digest() {
  local tag=$1 existing
  existing="$(resolve "$tag")" || return 1
  if [ -n "$existing" ] && [ "$existing" != "$digest" ]; then
    echo "::error::$image:$tag already points to $existing, expected $digest. Never overwrite a release version." >&2
    return 1
  fi
  printf '%s' "$existing"
}

for tag in "$@"; do version_digest "$tag" >/dev/null; done
if [ "$mode" = check ]; then exit 0; fi
if [ "$mode" = latest ]; then
  set -- latest
else
  set -- "$@" "sha-$GITHUB_SHA"
fi
for tag in "$@"; do
  if [[ "$tag" = latest || "$tag" = "sha-$GITHUB_SHA" ]]; then
    existing="$(resolve "$tag")"
  else
    existing="$(version_digest "$tag")"
  fi
  if [ "$existing" != "$digest" ]; then
    docker buildx imagetools create --tag "$image:$tag" "$image@$digest"
  fi
  [ "$(resolve "$tag")" = "$digest" ] || exit 1
done
