#!/bin/sh
set -eu
# BUILDPLATFORM downloads/verifies, TARGETARCH selects the glibc release.
case "${1:?Docker target architecture}" in
  amd64) node_arch=x64 ;;
  arm64) node_arch=arm64 ;;
  ppc64le) node_arch=ppc64le ;;
  s390x) node_arch=s390x ;;
  *) echo "Unsupported Node glibc architecture: $1" >&2; exit 1 ;;
esac
assets=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
archive="$work/node.tar.xz"
curl --fail --location --proto '=https' --tlsv1.2 --retry 3 \
  "https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-$node_arch.tar.xz" -o "$archive"
sh "$assets/verify.sh" "$archive" "$node_arch"
mkdir -p /verified-node
tar -xJf "$archive" -C /verified-node --strip-components=1 --no-same-owner
# Keep the verified Node release; replace only its bundled npm with this pinned release.
npm_archive="$work/npm.tgz"
curl --fail --location --proto '=https' --tlsv1.2 --retry 3 \
  'https://registry.npmjs.org/npm/-/npm-11.21.3.tgz' -o "$npm_archive"
printf '%s  %s\n' 'e427fe8c4f9772d6e11ffce338ea970be8adcbb79e73f4e4938425dfcb5feb0fb586da76c183c7984e1cd51d44b370d8db6ec0735e3e48bae5609c2406271b4e' "$npm_archive" | sha512sum --check --strict
rm -rf /verified-node/lib/node_modules/npm
mkdir /verified-node/lib/node_modules/npm
tar -xzf "$npm_archive" -C /verified-node/lib/node_modules/npm --strip-components=1 --no-same-owner
