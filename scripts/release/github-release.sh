#!/usr/bin/env bash
# Draft and publish the exact verified CLI assets. Never replace a public release.
set -euo pipefail
shopt -s inherit_errexit

repo="repos/$GITHUB_REPOSITORY"
tag=$2

fail() {
  echo "::error::$*" >&2
  exit 1
}

# Check the exact remote ref; matching-refs can also return prerelease tags.
tag_commit() {
  local object sha
  object="$(gh api "$repo/git/matching-refs/tags/$tag" |
    jq -c --arg ref "refs/tags/$tag" '.[] | select(.ref == $ref) | .object')" || return 1
  if [ -z "$object" ]; then return 0; fi
  while [ "$(jq -r .type <<<"$object")" = tag ]; do
    sha="$(jq -er .sha <<<"$object")" || return 1
    object="$(gh api "$repo/git/tags/$sha" | jq -ec .object)" || return 1
  done
  jq -er 'select(.type == "commit") | .sha' <<<"$object"
}

check_tag() {
  local commit
  commit="$(tag_commit)" || fail "Could not read tag $tag"
  [ -z "$commit" ] || [ "$commit" = "$GITHUB_SHA" ] || fail "Tag $tag already points to $commit."
}

# A delayed draft may be older than a release that became public meanwhile.
newest_stable_tag() {
  {
    printf '%s\n' "$tag"
    gh api --paginate "$repo/releases?per_page=100" |
      jq -r '.[] | select(.draft == false and .prerelease == false) | .tag_name
        | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))'
  } | sort -V | tail -n 1
}

fingerprint() {
  jq -c '{name, body, prerelease, assets: (.assets | sort_by(.name) | map({id,name,digest,state}))}' |
    sha256sum | cut -d' ' -f1
}

case "$1" in
  draft)
    bundle=$3
    check_tag
    existing="$(gh api --paginate "$repo/releases?per_page=100" |
      jq -cs --arg tag "$tag" '[.[][] | select(.tag_name == $tag)]')"
    case "$(jq length <<<"$existing")" in
      0) ;;
      1)
        id="$(jq -er --arg commit "$GITHUB_SHA" '.[0] | select(.draft and .target_commitish == $commit) | .id' <<<"$existing")" ||
          fail "A public release or a draft for a different commit already exists for $tag."
        # This is a hidden draft from a previous attempt at this exact release.
        gh api --method DELETE "$repo/releases/$id" >/dev/null
        ;;
      *) fail "Multiple releases for $tag. Resolve the draft conflict before retrying." ;;
    esac

    title="$(jq -er .announcement_title "$bundle/assets/dist-manifest.json")"
    prerelease=()
    if jq -e .announcement_is_prerelease "$bundle/assets/dist-manifest.json" >/dev/null; then
      prerelease+=(--prerelease)
    fi
    gh release create "$tag" --repo "$GITHUB_REPOSITORY" --draft --target "$GITHUB_SHA" --title "$title" \
      --notes-file "$bundle/notes.md" "${prerelease[@]}" "$bundle"/assets/*

    expected="$(cd "$bundle/assets" && sha256sum -- * | LC_ALL=C sort)"
    # Give the release and its uploaded asset metadata time to become visible.
    for attempt in 1 2 3 4 5; do
      if release="$(gh api --paginate "$repo/releases?per_page=100" |
        jq -ces --arg tag "$tag" --arg commit "$GITHUB_SHA" '
          [.[][] | select(.tag_name == $tag and .draft and .target_commitish == $commit)]
          | select(length == 1) | .[0]')"; then
        actual="$(jq -r '.assets[] | select(.state == "uploaded") |
          "\(.digest // "" | sub("^sha256:"; ""))  \(.name)"' <<<"$release" | LC_ALL=C sort)"
        if [ "$actual" = "$expected" ] && [ "$(jq '.assets | length' <<<"$release")" -eq "$(wc -l <<<"$expected")" ]; then
          id="$(jq -er .id <<<"$release")"
          assets="$(fingerprint <<<"$release")"
          printf 'id=%s\nassets=%s\n' "$id" "$assets" >> "$GITHUB_OUTPUT"
          exit 0
        fi
      fi
      if [ "$attempt" -lt 5 ]; then sleep 5; fi
    done
    fail "Draft $tag does not show the checked asset digests. Re-run the draft job."
    ;;

  publish)
    id=$3
    expected=$4
    [[ "$id" =~ ^[0-9]+$ && "$expected" =~ ^[0-9a-f]{64}$ ]] || fail "Missing verified draft identity."
    check_tag
    release="$(gh api "$repo/releases/$id")"
    jq -e --arg tag "$tag" --arg commit "$GITHUB_SHA" '
      .tag_name == $tag and .target_commitish == $commit' <<<"$release" >/dev/null
    [ "$(fingerprint <<<"$release")" = "$expected" ] || fail "The checked draft changed. Re-run the whole release."
    if jq -e .draft <<<"$release" >/dev/null; then
      latest=false
      if jq -e '.prerelease == false' <<<"$release" >/dev/null; then
        newest="$(newest_stable_tag)"
        if [ "$newest" = "$tag" ]; then latest=true; fi
      fi
      # Commit point: GitHub makes the release public and creates the tag.
      gh api --method PATCH "$repo/releases/$id" -F draft=false -f make_latest="$latest" >/dev/null
    fi
    for attempt in 1 2 3 4 5; do
      if release="$(gh api "$repo/releases/tags/$tag")" && commit="$(tag_commit)" &&
        [ "$commit" = "$GITHUB_SHA" ] &&
        jq -e --arg id "$id" '(.id | tostring) == $id and .draft == false' <<<"$release" >/dev/null; then
        exit 0
      fi
      if [ "$attempt" -lt 5 ]; then sleep 5; fi
    done
    fail "Could not verify public release $tag at $GITHUB_SHA. Re-run this job."
    ;;

  latest)
    release="$(gh api "$repo/releases/tags/$tag")"
    if jq -e .prerelease <<<"$release" >/dev/null; then exit 0; fi
    newest="$(newest_stable_tag)"
    if [ "$newest" != "$tag" ]; then exit 0; fi
    for attempt in 1 2 3 4 5; do
      if newest="$(gh api "$repo/releases/latest")"; then
        if [ "$(jq -er .tag_name <<<"$newest")" = "$tag" ]; then
          echo "latest=true" >> "$GITHUB_OUTPUT"
          exit 0
        fi
      fi
      if [ "$attempt" -lt 5 ]; then sleep 5; fi
    done
    fail "GitHub does not show $tag or a newer release as Latest. Re-run this job."
    ;;
esac
