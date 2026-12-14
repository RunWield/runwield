#!/usr/bin/env bash
# Install the latest Stable Mnemoteca for real Work Record integration checks.
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
case "$(uname -s)" in
    Linux) platform=linux ;;
    Darwin) platform=darwin ;;
    *) echo "Unsupported Mnemoteca CI platform" >&2; exit 1 ;;
esac
case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) echo "Unsupported Mnemoteca CI architecture" >&2; exit 1 ;;
esac

tag="${MNEMOTECA_TAG:-$(gh api repos/RunWield/mnemoteca/releases/latest --jq '.tag_name')}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid Stable Mnemoteca tag: $tag" >&2; exit 1; }
version="${tag#v}"
bin="$RUNNER_TEMP/runwield-ci-bin"
mkdir -p "$bin"

if [[ ! -x "$bin/mnemoteca" ]] || ! "$bin/mnemoteca" --version 2>/dev/null | grep -Fq "$version"; then
    asset="mnemoteca_${version}_${platform}_${arch}.tar.gz"
    download=$(mktemp -d "$RUNNER_TEMP/mnemoteca-download.XXXXXX")
    base="https://github.com/RunWield/mnemoteca/releases/download/$tag"
    curl --fail --location --retry 3 "$base/$asset" --output "$download/$asset"
    curl --fail --location --retry 3 "$base/checksums.txt" --output "$download/checksums.txt"
    checksum=$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1 }' "$download/checksums.txt")
    [[ "$checksum" =~ ^[0-9a-fA-F]{64}$ ]] || { echo "Missing or invalid checksum for $asset" >&2; exit 1; }
    (cd "$download" && printf '%s  %s\n' "$checksum" "$asset" | shasum -a 256 --check)
    tar -xzf "$download/$asset" -C "$bin" mnemoteca
fi
"$bin/mnemoteca" --version

fts_only=$(printf '%s' "${MNEMOTECA_FTS_ONLY:-}" | tr '[:upper:]' '[:lower:]')
if [[ "$fts_only" != "1" && "$fts_only" != "true" && "$fts_only" != "yes" && "$fts_only" != "on" ]]; then
    mnemoteca_lib_dir="${XDG_DATA_HOME:-$HOME/.local/share}/mnemoteca/lib"
    case "$platform" in
        linux) onnx_lib="$mnemoteca_lib_dir/libonnxruntime.so" ;;
        darwin) onnx_lib="$mnemoteca_lib_dir/libonnxruntime.dylib" ;;
    esac
    if [[ ! -e "$onnx_lib" ]]; then
        # The pinned GitHub runtime archives are unavailable; use the same version's verified PyPI native libraries.
        bun "$(dirname "$0")/install-ci-onnxruntime.ts" "$mnemoteca_lib_dir"
    fi
fi
attempt=1
delay=5
until "$bin/mnemoteca" setup; do
    if (( attempt >= 5 )); then
        echo "mnemoteca setup failed after $attempt attempts" >&2
        exit 1
    fi
    echo "mnemoteca setup attempt $attempt failed; retrying in ${delay}s..." >&2
    sleep "$delay"
    attempt=$((attempt + 1))
    delay=$((delay * 2))
done
