#!/bin/sh
# Install saguri.
#
#   curl -fsSL https://raw.githubusercontent.com/rtCamp/saguri/main/scripts/install.sh | sh
#
# Overridable:
#   SAGURI_REPO      owner/name to download from  (default rtCamp/saguri)
#   SAGURI_VERSION   git tag, or "latest"         (default latest)
#   SAGURI_BIN_DIR   install target               (default ~/.local/bin)
#   SAGURI_BASE_URL  serve the assets from somewhere else entirely (an
#                    internal mirror). Expects <base>/<asset> and
#                    <base>/SHA256SUMS. Skips the GitHub API.
#   SAGURI_TOKEN     GitHub token. Required while the repository is private:
#                    release assets on a private repo are not readable
#                    anonymously, and the unauthenticated download returns a
#                    404 that looks exactly like a missing build.
#
# Windows is built (sgr-windows-x64.exe) but not installed by this script.
set -eu

REPO="${SAGURI_REPO:-rtCamp/saguri}"
VERSION="${SAGURI_VERSION:-latest}"
BIN_DIR="${SAGURI_BIN_DIR:-$HOME/.local/bin}"
TOKEN="${SAGURI_TOKEN:-${GITHUB_TOKEN:-}}"

die() { printf 'install: %s\n' "$1" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux)  os=linux ;;
  *) die "unsupported OS $(uname -s). Windows: download sgr-windows-x64.exe from the releases page." ;;
esac

case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64)  arch=x64 ;;
  *) die "unsupported architecture $(uname -m)" ;;
esac

# darwin/linux x arm64/x64 are all built; no combination reaches here unbuilt.
asset="sgr-${os}-${arch}"

command -v curl >/dev/null 2>&1 || die "curl is required"
if command -v sha256sum >/dev/null 2>&1; then
  sha_check() { sha256sum -c --ignore-missing "$1"; }
elif command -v shasum >/dev/null 2>&1; then
  sha_check() { shasum -a 256 -c --ignore-missing "$1"; }
else
  die "need sha256sum or shasum to verify the download"
fi

# One curl invocation shape for both public and private repositories. The API
# asset route works either way given a token, so the token path is not a
# fallback -- it is the only route that works before the repo goes public.
fetch() { # fetch <url> <out>
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "Authorization: Bearer $TOKEN" -H 'Accept: application/octet-stream' -o "$2" "$1"
  else
    curl -fsSL -o "$2" "$1"
  fi
}

if [ -n "${SAGURI_BASE_URL:-}" ]; then
  asset_url="${SAGURI_BASE_URL%/}/$asset"
  sums_url="${SAGURI_BASE_URL%/}/SHA256SUMS"
elif [ -n "$TOKEN" ]; then
  api="https://api.github.com/repos/$REPO/releases"
  if [ "$VERSION" = latest ]; then api="$api/latest"; else api="$api/tags/$VERSION"; fi
  meta=$(curl -fsSL -H "Authorization: Bearer $TOKEN" "$api") \
    || die "cannot read $VERSION from $REPO. Is SAGURI_TOKEN valid for this repository?"
  # Resolve the asset id without requiring jq.
  asset_url=$(printf '%s' "$meta" | tr ',' '\n' | grep -A2 "\"name\": *\"$asset\"" | grep '"url"' | head -1 | sed 's/.*"\(https[^"]*\)".*/\1/')
  sums_url=$(printf '%s' "$meta" | tr ',' '\n' | grep -A2 '"name": *"SHA256SUMS"' | grep '"url"' | head -1 | sed 's/.*"\(https[^"]*\)".*/\1/')
  [ -n "$asset_url" ] || die "release $VERSION has no asset named $asset"
else
  base="https://github.com/$REPO/releases"
  if [ "$VERSION" = latest ]; then base="$base/latest/download"; else base="$base/download/$VERSION"; fi
  asset_url="$base/$asset"
  sums_url="$base/SHA256SUMS"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

printf 'downloading %s (%s)\n' "$asset" "$VERSION"
fetch "$asset_url" "$tmp/$asset" || die "download failed. A private repository needs SAGURI_TOKEN."

if fetch "$sums_url" "$tmp/SHA256SUMS" 2>/dev/null; then
  (cd "$tmp" && sha_check SHA256SUMS >/dev/null) || die "checksum mismatch for $asset -- refusing to install"
  printf 'checksum ok\n'
else
  die "no SHA256SUMS in release $VERSION -- refusing to install an unverified binary"
fi

# Verify before installing, not after: a binary that cannot report its own
# version must not land on PATH under a name someone will trust.
chmod +x "$tmp/$asset"
version=$("$tmp/$asset" version 2>/dev/null) || die "the downloaded binary does not run on this machine"

mkdir -p "$BIN_DIR"
# mv within one filesystem is atomic, so an interrupted install cannot leave a
# half-written sgr on PATH. /tmp may be a different filesystem, so stage first.
cp "$tmp/$asset" "$BIN_DIR/.sgr.tmp.$$"
chmod +x "$BIN_DIR/.sgr.tmp.$$"
mv -f "$BIN_DIR/.sgr.tmp.$$" "$BIN_DIR/sgr"

printf 'installed sgr %s to %s\n' "$version" "$BIN_DIR/sgr"

case ":$PATH:" in
  *":$BIN_DIR:"*) printf 'run: sgr doctor\n' ;;
  *) printf '\n%s is not on your PATH. Add it:\n  export PATH="%s:$PATH"\n' "$BIN_DIR" "$BIN_DIR" ;;
esac
