#!/usr/bin/env bash
# Select normal Rust checks and release cache probes after SDK selection.
set -euo pipefail

# Only these literals can reach the runner matrix, never API-provided labels.
platforms='["linux-x64","linux-arm64","darwin-arm64"]'
if [[ $GITHUB_REF_TYPE == tag ]]; then
  echo "platforms=$platforms" >> "$GITHUB_OUTPUT"
  exit 0
fi
if [[ $GITHUB_EVENT_NAME == schedule ]]; then exit 0; fi

changed_files() {
  # Compare the tested merge SHA on PRs. The API caps the list at 300.
  [[ ${BASE:-} =~ ^[0-9a-f]{40}$ && ! $BASE =~ ^0+$ &&
     $GITHUB_SHA =~ ^[0-9a-f]{40}$ && ! $GITHUB_SHA =~ ^0+$ ]] || return 1
  gh api "repos/$GITHUB_REPOSITORY/compare/$BASE...$GITHUB_SHA" | jq -ser '
    if length == 1 and .[0].status == "ahead" and
       (.[0].files | type == "array" and length < 300 and all(.[];
         (.filename | type == "string" and length > 0 and (test("[\u0000\r\n]") | not)) and
         (.status == "added" or .status == "modified" or .status == "removed") and
         .previous_filename == null and (.filename != "package.json" or .status == "modified")))
    then .[0].files | map(.filename) | join("\n")
    else error("Incomplete comparison or rename") end'
}

same_package_inputs() {
  # gateway/build.rs reads only these two fields. Compare the full base file,
  # not a potentially truncated patch, with the SDK-selected manifest.
  gh api -H 'Accept: application/vnd.github.raw+json' "repos/$GITHUB_REPOSITORY/contents/package.json?ref=$BASE" |
    jq -se --slurpfile selected package.json '
      def embedded: [.version, .homepage];
      length == 1 and ($selected | length == 1) and
      (.[0] | embedded | all(.[]; type == "string" and length > 0)) and
      ((.[0] | embedded) == ($selected[0] | embedded))' >/dev/null
}

missing_platforms() {
  local prefix="v0-rust-release-$RUST_VERSION-"
  gh cache list --ref "$GITHUB_REF" --key "$prefix" --limit 100 --json key,lastAccessedAt |
    jq -cse --arg prefix "$prefix" --argjson platforms "$platforms" '
      if length == 1 and (.[0] | type == "array" and all(.[]; .key | type == "string"))
      then .[0] else error("Invalid cache list") end |
      [.[] | select((.lastAccessedAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) > now - 7*86400) | .key] as $keys |
      $platforms | map(. as $platform | select(any($keys[]; startswith($prefix + $platform + "-")) | not))'
}

build='^((gateway|host-owner)/Cargo\.(toml|lock)|\.cargo/.*|rust-toolchain(\.toml)?|scripts/(build-host-owner\.ts|ci-native\.sh)|\.github/workflows/ci\.yml)$'
embedded='^(src/messaging/(messenger-command-catalog|telegram-command-languages)\.json|src/gateway/[^/]*sdk[^/]*\.ts|src/omp/repair-[^/]*\.ts|docs/OPERATIONS\.en\.md|skills/repair/SKILL\.md|assets/superagent-avatar\.jpg|test/fixtures/telegram-api-contract\.json)$'
if ! files=$(changed_files); then
  echo '::notice::No complete comparison; checking both binaries and probing release caches on main.'
  echo 'check_bins=true' >> "$GITHUB_OUTPUT"
elif grep -Eq "$build" <<< "$files"; then
  echo 'check_bins=true' >> "$GITHUB_OUTPUT"
else
  if grep -Eq "$embedded|^(gateway|host-owner)/" <<< "$files" ||
     { grep -Fxq package.json <<< "$files" && ! same_package_inputs; }; then
    echo 'check_bins=true' >> "$GITHUB_OUTPUT"
  fi
  if [[ $GITHUB_EVENT_NAME == push && $GITHUB_REF == refs/heads/main ]]; then
    if missing=$(missing_platforms); then
      platforms=$missing
    else
      echo '::notice::Release cache metadata unavailable; probing all platforms.'
    fi
  fi
fi
if [[ $GITHUB_REF == refs/heads/main ]]; then
  echo "platforms=$platforms" >> "$GITHUB_OUTPUT"
fi
