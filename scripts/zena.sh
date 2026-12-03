#!/bin/sh
# Downloads the pinned Zena compiler release and verifies its checksum, so CI and contributors build the engine
# with the same compiler without a Rust toolchain. Prints the binary's path, for ZENA. A different Zena version may
# produce a different engine.
#
#   ZENA=$(./scripts/zena.sh [dir])
set -e
TAG=v0.0.2-preview.1
DIR=${1:-${TMPDIR:-/tmp}/zena-$TAG}

if [ -x "$DIR/zena" ]; then
  echo "$DIR/zena"
  exit 0
fi

UNAME_S=$(uname -s)
UNAME_M=$(uname -m)
case "$UNAME_S-$UNAME_M" in
  Linux-x86_64)
    TARGET=x86_64-unknown-linux-gnu
    SHA256=90af3ae232d8d864665d51dc5afc4453447ffe48e4b77e71d39f2351e18ad430
    ;;
  Linux-aarch64)
    TARGET=aarch64-unknown-linux-gnu
    SHA256=2aae9621f7d6f8cbbf2c7d6eae7c3df4b6a512a27b3c062817b6ea8350d10f98
    ;;
  Darwin-arm64)
    TARGET=aarch64-apple-darwin
    SHA256=4abf219620a525751705c45799cddc2687cec613ca64dd2b334b8e4006b8efb2
    ;;
  *)
    echo "No Zena release for $UNAME_S $UNAME_M. Install from https://zena-lang.dev/install.sh instead." >&2
    exit 1
    ;;
esac

mkdir -p "$DIR"
ARCHIVE="$DIR/zena-$TAG-$TARGET.tar.gz"
URL="https://github.com/elematic/zena/releases/download/$TAG/zena-$TAG-$TARGET.tar.gz"
echo "Downloading $URL" >&2
curl -fsSL -o "$ARCHIVE" "$URL"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "$ARCHIVE" | awk '{print $1}')
else
  ACTUAL=$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')
fi
if [ "$ACTUAL" != "$SHA256" ]; then
  echo "Checksum mismatch for $ARCHIVE: expected $SHA256, got $ACTUAL" >&2
  rm -f "$ARCHIVE"
  exit 1
fi

tar -xzf "$ARCHIVE" -C "$DIR"
echo "$DIR/zena"
