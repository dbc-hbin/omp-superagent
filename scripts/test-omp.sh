#!/usr/bin/env bash
# Run CI with a stock release in a private directory, without replacing the user's OMP.
set -euo pipefail
export -n OMP_SUPERAGENT_SUPERKIT_GITHUB_TOKEN OMP_SUPERAGENT_SUPERKIT_TEST_TAG OMP_SUPERAGENT_SUPERKIT_TEST_SHA256
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

selection=${1-}
if [[ $# -gt 1 || ( $selection != --installed && ( ${OMP_TEST_COMMAND+x} || ${OMP_TEST_SUPERKIT_PACKAGE+x} || ${OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT+x} ) ) ]]; then
  echo 'Usage: bash scripts/test-omp.sh [release-tag|--latest|--installed]; use --installed for test input overrides.' >&2
  exit 2
fi
if [[ ! $selection || $selection == --latest || $selection == --installed ]]; then
  tag=$(gh release view --repo can1357/oh-my-pi --json tagName --jq .tagName)
else
  tag=$selection # CI shares this exact release with the packaging job.
fi
bun --no-env-file scripts/omp-sdk.ts "$tag"
export OMP_TEST_EXPECTED_VERSION=${tag#v}
unset GH_TOKEN
directory=$(mktemp -d "${TMPDIR:-/tmp}/omp-sa-test-cli.XXXXXXXX")
groups=()
fixtures=
cleanup() {
  trap '' INT TERM HUP USR1
  set +m # Cleanup helpers must not create more job-control groups.
  local pid tick
  if [[ $fixtures && ${groups[0]-} ]]; then
    # TERM alone would kill Bun before it could release detached fixtures.
    # Close admission first, then wait only for registered teardown, not tests.
    : > "$fixtures/cancel"
    for ((tick=0; tick<100; tick++)); do
      set -- "$fixtures"/active-*
      [[ -e $1 ]] && kill -0 -- "-${groups[0]}" 2>/dev/null || break
      sleep 0.05
    done
    if [[ -e $1 ]]; then echo "Native test fixture did not finish teardown: $(<"$1")" >&2; fi
  fi
  for pid in ${groups[@]+"${groups[@]}"}; do
    if [[ $fixtures ]]; then
      kill -TERM -- "-$pid" 2>/dev/null || continue
      for ((tick=0; tick<10; tick++)); do
        kill -0 -- "-$pid" 2>/dev/null || continue 2
        sleep 0.05
      done
    fi
    kill -KILL -- "-$pid" 2>/dev/null || : # Finished groups no longer exist.
  done
  wait
  find -P "$directory" -type d -exec chmod u+w {} + && rm -rf -- "$directory"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'read -r code < "$directory/failed"; exit "$code"' USR1
directory=$(cd -- "$directory" && pwd -P)

# Give each job a process group, including its grandchildren. Notify the
# parent on failure even on macOS Bash 3, which lacks wait -n.
set -m
start() {
  (
    set +m
    trap 'code=$?; if (( code )); then echo "$code" > "$directory/failed"; kill -USR1 "$$"; fi' EXIT
    "$@"
  ) &
  groups+=("$!")
}
join() {
  local pid
  for pid in "${groups[@]}"; do wait "$pid"; done
  groups=()
}

prepare_superkit() {
  export OMP_SUPERAGENT_SUPERKIT_GITHUB_TOKEN OMP_SUPERAGENT_SUPERKIT_TEST_TAG OMP_SUPERAGENT_SUPERKIT_TEST_SHA256
  bun --no-env-file scripts/prepare-super.ts --root "$OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT"
}

build_native() {
  if [[ $selection == --installed ]]; then
    bun run build:native
    return
  fi
  if [[ ${OMP_CI_TEST_PROFILE-} == 1 ]]; then
    bun --no-env-file scripts/build-host-owner.ts --ci
  else
    bun run build:native --install
  fi
  for binary in "host-owner/bin/omp-host-owner-$platform" "gateway/bin/omp-gateway-$platform"; do
    if [[ ! -x $binary ]]; then
      echo "Source installation did not create an executable $binary." >&2
      exit 1
    fi
  done
}

download_omp() {
  asset="omp-$platform"
  url="https://github.com/can1357/oh-my-pi/releases/download/$tag"
  echo "Testing stock OMP $tag ($asset)"
  curl --parallel --fail-early --fail --silent --show-error --location \
    --output "$directory/SHA256SUMS.txt" "$url/SHA256SUMS.txt" \
    --output "$directory/$asset" "$url/$asset"
  (
    cd -- "$directory"
    grep -E "^[[:xdigit:]]{64}  $asset\$" SHA256SUMS.txt | shasum -a 256 -c -
    mv -- "$asset" omp
    chmod 700 omp
  )
  actual=$("$directory/omp" --version)
  if [[ $actual != "omp/${tag#v}" ]]; then
    echo "OMP release $tag reported '$actual'; refusing to test a different version." >&2
    exit 1
  fi
}

if [[ $selection == --installed ]]; then
  unset OMP_CI_TEST_PROFILE
else
  start bun install --frozen-lockfile --ignore-scripts
  join
  platform=$(bun --no-env-file -p '`${process.platform}-${process.arch}`')
  start download_omp
  if [[ $platform == darwin-* && ${OMP_CI_TEST_PROFILE-} == 1 ]]; then
    # cargo test must see the same libsqlite3-sys input as the native builder.
    sdk=$(/usr/bin/xcrun --sdk macosx --show-sdk-path)
    export SQLITE3_LIB_DIR="$sdk/usr/lib"
  fi
fi
if [[ ! ${OMP_TEST_SUPERKIT_PACKAGE+x} && ! ${OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT+x} ]]; then
  export OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT="$directory/managed"
  start prepare_superkit
fi
start build_native
CI=true start bun --no-env-file run check
join

if [[ $selection != --installed ]]; then export PATH="$directory:$PATH"; fi
if [[ ! ${OMP_TEST_NATIVES_DIR-} ]]; then
  export OMP_TEST_NATIVES_DIR="$directory/natives"
  mkdir "$OMP_TEST_NATIVES_DIR"
fi
mkdir -m 700 "$directory/fixtures"
fixtures="$directory/fixtures"
OMP_TEST_CANCELLATION_DIR="$fixtures" start bun --no-env-file scripts/ci.ts
join
