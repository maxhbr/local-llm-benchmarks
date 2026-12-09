#!/usr/bin/env bash
# Run generate-benchmarks-toml.sh against the default litellm endpoint
# plus the per-host direct endpoints on gfx1151 and rtx5090.
# Add --variants flag to include variant benchmarks
# Add --reasoning-efforts to write each model's reasoning_effort list active
# (by default it is written as a comment next to the model).
#
# Reasoning efforts come from LiteLLM /model/info.  The default litellm host
# has no reasoning metadata, so REASONING_INFO_URLS (default: the local router
# on localhost:4000) fills it in; set it to "" to skip that source.

set -euo pipefail

# Parse command line arguments for --variants flag
ENABLE_VARIANTS=false
ENABLE_REASONING_EFFORTS=false
for arg in "$@"; do
    case "$arg" in
        --variants)          ENABLE_VARIANTS=true ;;
        --reasoning-efforts) ENABLE_REASONING_EFFORTS=true ;;
    esac
done
REASONING_INFO_URLS="${REASONING_INFO_URLS-http://localhost:4000/model/info}"

# Benchmark list written into the generated files.  "aider" goes last since it
# is the heaviest benchmark.
BENCHMARKS="${BENCHMARKS:-llama-benchy, tool-eval-bench, llmprobe, aider}"

# Define script directory and generate script path
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
GEN="${SCRIPT_DIR}/generate-benchmarks-toml.sh"

# Default litellm host (uses script defaults for ENDPOINT_URL / ENDPOINT_NAME).
echo "==> litellm (default endpoint)" >&2
ENABLE_VARIANTS="$ENABLE_VARIANTS" \
ENABLE_REASONING_EFFORTS="$ENABLE_REASONING_EFFORTS" \
REASONING_INFO_URLS="$REASONING_INFO_URLS" \
BENCHMARKS="$BENCHMARKS" \
    "$GEN"

# Direct hosts: host_url | producer | backend_label
hosts=(
    "http://gfx1151.thing.wg0.maxhbr.local|gfx1151|vulkan"
    "http://rtx5090.thing.wg0.maxhbr.local|rtx5090|cuda"
)

for entry in "${hosts[@]}"; do
    IFS='|' read -r host producer backend_label <<<"$entry"
    name="$(printf '%s' "$host" | sed -E 's#^https?://##; s#/.*$##')"
    echo "==> direct: ${name} (${producer}/${backend_label})" >&2
    ENABLE_VARIANTS="$ENABLE_VARIANTS" \
    BENCHMARKS="$BENCHMARKS" \
    ENDPOINT_URL="${host%/}/v1" \
    ENDPOINT_NAME="$name" \
    ENDPOINT_BACKEND="direct" \
    ENDPOINT_PRODUCER="$producer" \
    ENDPOINT_BACKEND_LABEL="$backend_label" \
        "$GEN"
done