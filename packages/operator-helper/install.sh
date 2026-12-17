#!/bin/sh
set -eu
umask 077

fail() {
  printf 'DevChain helper: %s\n' "$*" >&2
  exit 1
}

unsupported() {
  fail 'Unsupported platform. Use Linux with glibc or macOS on x64 or arm64.'
}

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) platform=linux-x64 ;;
  Linux:aarch64|Linux:arm64) platform=linux-arm64 ;;
  Darwin:x86_64) platform=darwin-x64 ;;
  Darwin:arm64) platform=darwin-arm64 ;;
  *) unsupported ;;
esac
case "$platform" in
  linux-*)
    case "$(getconf GNU_LIBC_VERSION 2>/dev/null || true)" in
      'glibc '*) ;;
      *) unsupported ;;
    esac
    ;;
esac

[ -n "${DEVCHAIN_HELPER_OFFER:-}" ] || fail 'Provide DEVCHAIN_HELPER_OFFER from DevChain.'
package_dir=$(CDPATH='' cd -P "$(dirname "$0")" && pwd)
bundle="$package_dir/dist/helper.mjs"
[ -f "$bundle" ] || fail 'The helper bundle is missing.'

# The bundle's build reads this value from apps/host-image/versions.env.
node_version=$(sed -n '2s|^// devchain-helper-node-version=||p' "$bundle")
case "$node_version/$platform" in
  # SHA-256 values from https://nodejs.org/en/blog/release/v24.21.0#shasums
  24.21.0/linux-x64)   node_sha256=6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff ;;
  24.21.0/linux-arm64) node_sha256=724282c3b43aec998aa9527380465b45d229e021b58035f5f4f63095eabfe5d5 ;;
  24.21.0/darwin-x64)  node_sha256=1462cb3b3046b815cf8ea436d3da450ec1a9f11dac7e5a46b0ada5305d7e8097 ;;
  24.21.0/darwin-arm64) node_sha256=bed7eea5325e1108f32ce5228ddd6a5f0f08a499ee42aa7442aea583702f6057 ;;
  *) fail 'This bundle has no matching Node.js checksum pin.' ;;
esac

case "${HOME:-}" in
  /*) root="$HOME/.devchain-helper" ;;
  *) fail 'HOME must be an absolute path.' ;;
esac
installer_user=$(id -un 2>/dev/null) || installer_user=$(id -u)

check_install_path() {
  if ! owned_path=$(find -P "$1" -prune -type "$2" -user "$installer_user" ! -perm -020 ! -perm -002 -print) ||
    [ -z "$owned_path" ]; then
    fail "Unsafe install path: $1. Check its type, owner, and write permissions."
  fi
}

check_existing_path() {
  if [ -L "$1" ] || [ -e "$1" ]; then
    check_install_path "$1" "$2"
  fi
}

if [ ! -L "$root" ] && [ ! -e "$root" ]; then
  # Apply the explicit mode to the install root, leaving its parent to the umask.
  # shellcheck disable=SC2174
  mkdir -p -m 700 "$root"
fi
check_install_path "$root" d
for directory in "$root/bin" "$root/lib" "$root/node"; do
  check_existing_path "$directory" d
done
helper="$root/lib/helper.mjs"
launcher="$root/bin/devchain-operator-helper"
check_existing_path "$helper" f
check_existing_path "$launcher" f

system_node=$(command -v node || true)
node_major=
if [ -n "$system_node" ]; then
  node_major=$("$system_node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
fi
case "$node_major" in
  ''|*[!0-9]*) node_major=0 ;;
esac
if [ "$node_major" -ge 22 ]; then
  node_path=$(CDPATH='' cd -P "$(dirname "$system_node")" && pwd)/$(basename "$system_node")
else
  archive_base="node-v$node_version-$platform"
  node_path="$root/node/$archive_base"
  check_existing_path "$node_path" f
fi

# The already checked root is the parent of all three destinations.
# shellcheck disable=SC2174
mkdir -p -m 700 "$root/bin" "$root/lib" "$root/node"
for directory in "$root/bin" "$root/lib" "$root/node"; do
  check_install_path "$directory" d
done
work=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf -- "$work"' 0
trap 'exit 1' HUP INT TERM

if [ "$node_major" -lt 22 ] &&
  { [ ! -x "$node_path" ] || [ "$("$node_path" --version 2>/dev/null || true)" != "v$node_version" ]; }; then
  if command -v sha256sum >/dev/null 2>&1; then
    sha256() { sha256sum "$1"; }
  elif command -v shasum >/dev/null 2>&1; then
    sha256() { shasum -a 256 "$1"; }
  else
    fail 'Install sha256sum or shasum to verify the Node.js download.'
  fi
  printf 'Downloading Node.js %s for %s\n' "$node_version" "$platform" >&2
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --output "$work/node.tar.gz" "https://nodejs.org/dist/v$node_version/$archive_base.tar.gz"
  checksum=$(sha256 "$work/node.tar.gz")
  [ "${checksum%% *}" = "$node_sha256" ] || fail 'The Node.js download failed checksum verification.'
  tar -xOzf "$work/node.tar.gz" "$archive_base/bin/node" > "$work/node"
  chmod 700 "$work/node"
  mv -f "$work/node" "$node_path"
fi

shell_quote() {
  printf "'"
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
  printf "'"
}

cp "$bundle" "$work/helper.mjs"
{
  printf '#!/bin/sh\nexec '
  shell_quote "$node_path"
  printf ' '
  shell_quote "$helper"
  printf ' "$@"\n'
} > "$work/launcher"
chmod 700 "$work/launcher"
mv -f "$work/helper.mjs" "$helper"
mv -f "$work/launcher" "$launcher"
"$launcher" enroll
