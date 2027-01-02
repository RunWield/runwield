#!/usr/bin/env bash
set -euo pipefail

HOST="${RUNWIELD_MAC_RUNNER_HOST:-10.1.1.6}"
REPO="RunWield/runwield"
LABELS="runwield-release"
COUNT="4"
PARALLEL=0
CPUS="8"
MEMORY="16384"
USE_SOFTNET=1

usage() {
    cat <<'USAGE'
Usage: scripts/run-mac-release-runner.sh [options]

Boot disposable Tart macOS VMs on the Mac Studio for macOS ARM64 jobs in
release.yml and release-unix.yml. Pass short-lived registration tokens over
SSH stdin so no runner stays idle and no token stays on the host.

After pushing a release tag, use the default self-hosted runner pool:
  Candidate (4 slots: unix-checks source and package, native-package-check
  darwin-arm64, and homebrew-check):
    bun run release:mac-runner --parallel
  Stable (5 slots: Candidate jobs plus homebrew-package):
    bun run release:mac-runner --count 5 --parallel

For a single-release GitHub-hosted fallback, cancel the tag-triggered
release-gate run for the tag first so it does not block the new run. Then run:
  gh workflow run release.yml -f tag=<tag> -f macos_runner=github-hosted

Options:
  --host <host>       SSH host (default: $RUNWIELD_MAC_RUNNER_HOST or 10.1.1.6)
  --repo <owner/repo> GitHub repository (default: RunWield/runwield)
  --labels <csv>      Runner labels (default: runwield-release)
  --count <n>         Number of single-job runners (default: 4; pass 5 for Stable or 2 for standalone Unix checks)
  --parallel          Run up to 2 VMs concurrently across all requested slots (default: sequential)
  --cpus <n>          vCPUs per VM (default: 8)
  --memory <mb>       Memory per VM in MB (default: 16384)
  --no-softnet        Disable Softnet LAN isolation (for local debugging)
  -h, --help          Show this help message
USAGE
}

is_positive_int() {
    [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) HOST="$2"; shift 2 ;;
        --repo) REPO="$2"; shift 2 ;;
        --labels) LABELS="$2"; shift 2 ;;
        --count) COUNT="$2"; shift 2 ;;
        --parallel) PARALLEL=1; shift ;;
        --cpus) CPUS="$2"; shift 2 ;;
        --memory) MEMORY="$2"; shift 2 ;;
        --no-softnet) USE_SOFTNET=0; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
    esac
done

is_positive_int "${COUNT}" || { echo "--count must be a positive integer: ${COUNT}" >&2; exit 2; }
is_positive_int "${CPUS}" || { echo "--cpus must be a positive integer: ${CPUS}" >&2; exit 2; }
is_positive_int "${MEMORY}" || { echo "--memory must be a positive integer: ${MEMORY}" >&2; exit 2; }

gh auth status >/dev/null

PIDS=()
POOL_DIR=""
cleanup() {
    for pid in "${PIDS[@]:-}"; do
        kill "${pid}" >/dev/null 2>&1 || true
    done
    if [[ -n "${POOL_DIR}" ]]; then
        rm -rf "${POOL_DIR}"
    fi
}
trap cleanup INT TERM

run_slot() {
    local slot="$1"
    local token
    token="$(gh api -X POST "repos/${REPO}/actions/runners/registration-token" --jq .token)"
    if [[ -z "${token}" ]]; then
        echo "Failed to mint GitHub runner registration token for slot ${slot}." >&2
        return 1
    fi

    local softnet_flag=""
    if [[ "${USE_SOFTNET}" -eq 1 ]]; then
        softnet_flag="--softnet"
    fi

    local repo_q labels_q cpus_q memory_q
    repo_q="$(printf '%q' "${REPO}")"
    labels_q="$(printf '%q' "${LABELS}")"
    cpus_q="$(printf '%q' "${CPUS}")"
    memory_q="$(printf '%q' "${MEMORY}")"

    echo "[mac-runner] Starting ephemeral runner slot ${slot}/${COUNT} on ${HOST} (cpus=${CPUS}, memory=${MEMORY}MB, softnet=${USE_SOFTNET})..."
    printf '%s\n' "${token}" | ssh -o BatchMode=yes "${HOST}" \
        "~/runwield-runner/run-ephemeral.sh --repo ${repo_q} --labels ${labels_q} --cpus ${cpus_q} --memory ${memory_q} ${softnet_flag}"
    unset token
}

if [[ "${PARALLEL}" -eq 1 ]]; then
    POOL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/runwield-mac-runner.XXXXXX")"
    workers=2
    if [[ "${COUNT}" -lt 2 ]]; then
        workers="${COUNT}"
    fi
    run_worker() {
        local slot
        for slot in $(seq 1 "${COUNT}"); do
            if mkdir "${POOL_DIR}/slot-${slot}" 2>/dev/null; then
                run_slot "${slot}" || return 1
            fi
        done
    }
    for _ in $(seq 1 "${workers}"); do
        run_worker &
        PIDS+=("$!")
    done
    status=0
    for pid in "${PIDS[@]}"; do
        if ! wait "${pid}"; then
            status=1
        fi
    done
    rm -rf "${POOL_DIR}"
    POOL_DIR=""
    exit "${status}"
else
    for slot in $(seq 1 "${COUNT}"); do
        run_slot "${slot}"
    done
fi
