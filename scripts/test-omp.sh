#!/usr/bin/env bash
# Run CI with a stock release in a private directory, without replacing the user's OMP.
set -euo pipefail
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
trap 'find -P "$directory" -type d -exec chmod u+w {} + && rm -rf -- "$directory"' EXIT
directory=$(cd -- "$directory" && pwd -P)

# Prepare the rolling release through the same installer and probe as
# postinstall, without also installing it into the checkout.
if [[ $selection != --installed ]]; then
  bun install --frozen-lockfile --ignore-scripts
fi
if [[ ! ${OMP_TEST_SUPERKIT_PACKAGE+x} && ! ${OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT+x} ]]; then
  export OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT="$directory/managed"
  bun --no-env-file scripts/prepare-super.ts --root "$OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT"
fi
# Loading and behavior checks use the same selected latest Superkit release.
unset OMP_SUPERAGENT_SUPERKIT_GITHUB_TOKEN OMP_SUPERAGENT_SUPERKIT_TEST_TAG OMP_SUPERAGENT_SUPERKIT_TEST_SHA256
if [[ $selection == --installed ]]; then
  bun run build:native
  bun --no-env-file scripts/ci.ts
  exit
fi
bun run build:native --install
platform=$(bun --no-env-file -p '`${process.platform}-${process.arch}`')
for binary in "host-owner/bin/omp-host-owner-$platform" "gateway/bin/omp-gateway-$platform"; do
  if [[ ! -x $binary ]]; then
    echo "Source installation did not create an executable $binary." >&2
    exit 1
  fi
done
asset=$(bun --no-env-file -p '`omp-${process.platform}-${process.arch}`')
url="https://github.com/can1357/oh-my-pi/releases/download/$tag"
echo "Testing stock OMP $tag ($asset)"
for file in SHA256SUMS.txt "$asset"; do
  curl --fail --silent --show-error --location "$url/$file" --output "$directory/$file"
done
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
# Both Superagent binaries and the selected Superkit were prepared before OMP.
PATH="$directory:$PATH" bun --no-env-file scripts/ci.ts
