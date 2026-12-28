#!/usr/bin/env bash
set -euo pipefail

# The source contract test checks the same CLI version as the installer.
version=$(sed -n 's/^CYMBAL_VERSION="\([^"]*\)"$/\1/p' install.sh)
platform=$(uname -s)
arch=$(uname -m)
case "$platform" in
    Linux) name="cymbal_${version}_linux_${arch/aarch64/arm64}.tar.gz" ;;
    Darwin) name="cymbal_${version}_darwin_${arch}.tar.gz" ;;
    MINGW*|MSYS*)
        name="cymbal_${version}_windows_x86_64.zip"
        RUNNER_TEMP=$(cygpath -u "$RUNNER_TEMP")
        ;;
    *) printf 'Unsupported Cymbal CI platform: %s\n' "$platform" >&2; exit 1 ;;
esac

bin_dir="$RUNNER_TEMP/runwield-ci-bin"
mkdir -p "$bin_dir"
archive_dir=$(mktemp -d "$RUNNER_TEMP/cymbal.XXXXXX")
trap 'rm -r "$archive_dir"' EXIT
base="https://github.com/1broseidon/cymbal/releases/download/$version"
curl -fsSL --retry 3 "$base/checksums.txt" -o "$archive_dir/checksums.txt"
curl -fsSL --retry 3 "$base/$name" -o "$archive_dir/$name"
(
    cd "$archive_dir"
    checksum=$(awk -v name="$name" '$2 == name { print; found=1 } END { if (!found) exit 1 }' checksums.txt)
    if command -v sha256sum >/dev/null; then
        printf '%s\n' "$checksum" | sha256sum -c -
    else
        printf '%s\n' "$checksum" | shasum -a 256 -c -
    fi
    case "$name" in
        *.zip) unzip -q "$name" ;;
        *) tar -xzf "$name" ;;
    esac
)
case "$name" in
    *.zip) executable=cymbal.exe ;;
    *) executable=cymbal ;;
esac
source_path=$(find "$archive_dir" -type f -name "$executable" -print -quit)
test -n "$source_path"
install -m 755 "$source_path" "$bin_dir/$executable"
"$bin_dir/$executable" --version
if [[ "$name" == *.zip ]]; then cygpath -w "$bin_dir" >> "$GITHUB_PATH"; else printf '%s\n' "$bin_dir" >> "$GITHUB_PATH"; fi
