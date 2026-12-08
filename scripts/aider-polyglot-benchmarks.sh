#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

AIDER_REPO="https://github.com/Aider-AI/aider.git"
POLYGLOT_REPO="https://github.com/Aider-AI/polyglot-benchmark.git"

usage() {
    cat <<EOF
Usage: $(basename "$0") --endpoint <url> --model <name> [options]

Run Aider polyglot benchmarks against a local LLM endpoint inside a container.
Repos are cloned automatically on first run into work/aider/.

Required:
  --endpoint <url>     OpenAI-compatible API base URL (e.g. http://localhost:8080/v1)
  --model <name>       Model name as recognized by the endpoint (prefixed with openai/ automatically)
                       If omitted, lists available models from the endpoint

Common options:
  --api-key <key>           API key (default: dummy-key)
  --output-dir <path>       Root directory for results (default: ./benchmarks)
  --work-dir <path>         Directory for cached clones/image (default: ./work)
  --run-name <name>         Name for this benchmark run (default: derived from --model)
  --rebuild                 Rebuild the container image before running
  --shell-only              Drop into the container shell instead of running the benchmark
  --new                     Re-run even if the output symlink already exists
  --verbose                 Print the full container output (model responses,
                            test output) to the terminal. By default only the
                            per-test YAML summaries are shown; run.log always
                            gets the full output.
  -h, --help                Show this help message

aider options:
  --container-runtime <rt>  Container runtime: podman or docker (default: auto-detect)
  --edit-format <fmt>       Edit format for aider (default: whole)
  --num-tests <n>           Number of test exercises to run (default: all)
  --threads <n>             Number of parallel threads (default: 1)
  --request-timeout <secs>  Per-LLM-request HTTP timeout in seconds.  Bump this
                            when you see 'litellm.Timeout' errors (e.g. 1200).
  --reasoning-effort <lvl>  Send this OpenAI reasoning_effort (e.g. low, high, max)
                            with every request (aider --reasoning-effort).

Examples:
  $(basename "$0") --endpoint http://localhost:8080/v1 --model my-qwen-model
  $(basename "$0") --endpoint http://172.17.0.1:8080/v1 --model my-model --num-tests 10 --threads 2
EOF
    exit 0
}

ENDPOINT=""
MODEL=""
API_KEY="dummy-key"
OUTPUT_DIR="./benchmarks"
WORK_DIR="./work"
RUN_NAME=""
CONTAINER_RUNTIME=""
EDIT_FORMAT="whole"
NUM_TESTS=""
THREADS=1
REQUEST_TIMEOUT="3300"
REASONING_EFFORT=""
REBUILD=false
SHELL_ONLY=false
NEW=false
VERBOSE=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --endpoint)           ENDPOINT="$2"; shift 2 ;;
        --model)              MODEL="$2"; shift 2 ;;
        --api-key)            API_KEY="$2"; shift 2 ;;
        --output-dir)         OUTPUT_DIR="$2"; shift 2 ;;
        --work-dir)           WORK_DIR="$2"; shift 2 ;;
        --run-name)           RUN_NAME="$2"; shift 2 ;;
        --container-runtime)  CONTAINER_RUNTIME="$2"; shift 2 ;;
        --edit-format)        EDIT_FORMAT="$2"; shift 2 ;;
        --num-tests)          NUM_TESTS="$2"; shift 2 ;;
        --threads)            THREADS="$2"; shift 2 ;;
        --request-timeout)    REQUEST_TIMEOUT="$2"; shift 2 ;;
        --reasoning-effort)   REASONING_EFFORT="$2"; shift 2 ;;
        --rebuild)            REBUILD=true; shift ;;
        --shell-only)         SHELL_ONLY=true; shift ;;
        --new)                NEW=true; shift ;;
        --verbose)            VERBOSE=true; shift ;;
        -h|--help)            usage ;;
        *) echo "Unknown option: $1"; usage ;;
    esac
done

if [[ -z "$ENDPOINT" ]]; then
    echo "Error: --endpoint is required" >&2
    usage
fi

if [[ -z "$MODEL" ]]; then
    echo ">>> No --model specified. Available models from $ENDPOINT/models:"
    echo ""
    list_models "$ENDPOINT" "$API_KEY"
    echo ""
    echo "Re-run with --model <name> to start the benchmark."
    exit 0
fi

if [[ -z "$RUN_NAME" ]]; then
    RUN_NAME="$(slugify_model "$MODEL")"
fi

_bench_tag="aider"
if [[ "$EDIT_FORMAT" != "whole" ]]; then
    _bench_tag="aider-$EDIT_FORMAT"
fi

# Skip if the output symlink already exists (unless --new was passed).
if [[ "$NEW" == false && "$SHELL_ONLY" == false ]]; then
    _slug="$(slugify_model "$RUN_NAME")"
    _output_abs="$(cd "$OUTPUT_DIR" 2>/dev/null && pwd || echo "$OUTPUT_DIR")"
    _symlink="$_output_abs/$_slug/$_bench_tag.txt"
    if [[ -L "$_symlink" ]]; then
        echo ">>> SKIP [$MODEL] $_bench_tag: output symlink already exists at $_symlink"
        echo "    (use --new to force a fresh run)"
        exit 0
    fi
fi

CONTAINER_RUNTIME="$(pick_container_runtime "$CONTAINER_RUNTIME")"
echo ">>> Using container runtime: $CONTAINER_RUNTIME"

mkdir -p "$WORK_DIR"
WORK_DIR="$(cd "$WORK_DIR" && pwd)"
AIDER_DIR="$WORK_DIR/aider"
POLYGLOT_DIR="$AIDER_DIR/tmp.benchmarks/polyglot-benchmark"

if [[ ! -d "$AIDER_DIR" ]]; then
    echo ">>> Cloning aider repository..."
    git clone "$AIDER_REPO" "$AIDER_DIR"
fi

mkdir -p "$AIDER_DIR/tmp.benchmarks"

if [[ ! -d "$POLYGLOT_DIR" ]]; then
    echo ">>> Cloning polyglot-benchmark repository..."
    git clone "$POLYGLOT_REPO" "$POLYGLOT_DIR"
fi

IMAGE_EXISTS=false
if $CONTAINER_RUNTIME image inspect aider-benchmark &>/dev/null; then
    IMAGE_EXISTS=true
fi

if [[ "$IMAGE_EXISTS" == false || "$REBUILD" == true ]]; then
    echo ">>> Building container image..."
    $CONTAINER_RUNTIME build \
        --file "$AIDER_DIR/benchmark/Dockerfile" \
        -t aider-benchmark \
        "$AIDER_DIR"
fi

CONTAINER_ENDPOINT="$ENDPOINT"
if [[ "$ENDPOINT" =~ ^http://localhost(:[0-9]+)? ]]; then
    CONTAINER_ENDPOINT="${ENDPOINT/localhost/host.containers.internal}"
elif [[ "$ENDPOINT" =~ ^http://127\.0\.0\.1(:[0-9]+)? ]]; then
    CONTAINER_ENDPOINT="${ENDPOINT/127.0.0.1/host.containers.internal}"
fi

# Detect the podman host gateway IP (the host's IP on the container network).
# The ``host-gateway`` keyword sometimes fails to resolve in certain podman
# configurations, so we try to use the actual IP instead.
HOST_GATEWAY_IP=""
if [[ "$CONTAINER_RUNTIME" == "podman" ]]; then
    # Try to get the gateway from the default podman network (jq is in commonRuntime).
    HOST_GATEWAY_IP=$($CONTAINER_RUNTIME network inspect podman 2>/dev/null \
        | jq -r '.[0].subnets[0].gateway // empty' 2>/dev/null)

    if [[ -z "$HOST_GATEWAY_IP" ]]; then
        # Fallback: probe common podman default gateway IPs against the
        # endpoint's port (extract from $ENDPOINT).
        _probe_port="${ENDPOINT#*:}"       # strip "http:" → "//localhost:22545/v1"
        _probe_port="${_probe_port##*:}"   # strip "//localhost:" → "22545/v1"
        _probe_port="${_probe_port%%/*}"   # strip "/v1" → "22545"
        for _candidate in 10.88.0.1 10.89.0.1 10.0.2.1; do
            if timeout 2 bash -c "echo >/dev/tcp/$_candidate/$_probe_port" 2>/dev/null; then
                HOST_GATEWAY_IP=$_candidate
                break
            fi
        done
    fi
fi

if [[ -n "$HOST_GATEWAY_IP" ]]; then
    HOST_GATEWAY_FLAG="--add-host=host.containers.internal:$HOST_GATEWAY_IP"
else
    HOST_GATEWAY_FLAG="--add-host=host.containers.internal:host-gateway"
fi
if [[ "$CONTAINER_RUNTIME" == "docker" ]]; then
    HOST_GATEWAY_FLAG="--add-host=host.docker.internal:host-gateway"
fi

NUM_TESTS_FLAG=""
if [[ -n "$NUM_TESTS" ]]; then
    NUM_TESTS_FLAG="--num-tests $NUM_TESTS"
fi

# For --request-timeout, use aider's official config mechanism instead of
# patching: a model-settings YAML with the `aider/extra_params` entry, which
# aider deep-merges into every model's extra_params (see aider/models.py).
EXTRA_MODEL_SETTINGS_FLAG=""
if [[ -n "$REQUEST_TIMEOUT" ]]; then
    EXTRA_MODEL_SETTINGS_FILE="$AIDER_DIR/aider-extra-model-settings.yml"
    cat > "$EXTRA_MODEL_SETTINGS_FILE" <<EOF
- name: aider/extra_params
  extra_params:
    timeout: $REQUEST_TIMEOUT
EOF
    echo ">>> Wrote $EXTRA_MODEL_SETTINGS_FILE (timeout: ${REQUEST_TIMEOUT}s)"
    EXTRA_MODEL_SETTINGS_FLAG="--read-model-settings /aider/aider-extra-model-settings.yml"
fi

# aider puts this into extra_body.reasoning_effort for openai/ models, so the
# field reaches the endpoint unchanged (see Model.set_reasoning_effort).
REASONING_EFFORT_FLAG=""
if [[ -n "$REASONING_EFFORT" ]]; then
    REASONING_EFFORT_FLAG="--reasoning-effort $REASONING_EFFORT"
fi

BENCHMARK_CMD="benchmark/benchmark.py $RUN_NAME \
  --model openai/$MODEL \
  --edit-format $EDIT_FORMAT \
  --new \
  --exercises-dir polyglot-benchmark \
  --threads $THREADS \
  $NUM_TESTS_FLAG \
  $REASONING_EFFORT_FLAG \
  $EXTRA_MODEL_SETTINGS_FLAG"

init_run_dir "$OUTPUT_DIR" "$RUN_NAME" "$_bench_tag"
# Absolute path needed for the bind-mount.
RUN_DIR_ABS="$(cd "$RUN_DIR" && pwd)"
STATS_FILE="$RUN_DIR/stats.txt"

write_meta \
    "bench=aider" \
    "model=$MODEL" \
    "endpoint=$ENDPOINT" \
    "container_endpoint=$CONTAINER_ENDPOINT" \
    "run_name=$RUN_NAME" \
    "edit_format=$EDIT_FORMAT" \
    "num_tests=${NUM_TESTS:-all}" \
    "threads=$THREADS" \
    "request_timeout=${REQUEST_TIMEOUT:-default}" \
    "reasoning_effort=${REASONING_EFFORT:-default}" \
    "container_runtime=$CONTAINER_RUNTIME"

RUN_ARGS=(
    -it --rm
    --memory=12g
    --memory-swap=12g
    $HOST_GATEWAY_FLAG
    -v "$AIDER_DIR":/aider
    -v "$AIDER_DIR/tmp.benchmarks":/benchmarks
    -v "$RUN_DIR_ABS":/run
    -e OPENAI_API_KEY="$API_KEY"
    -e OPENAI_API_BASE="$CONTAINER_ENDPOINT"
    -e AIDER_DOCKER=1
    -e AIDER_BENCHMARK_DIR=/benchmarks
    -e RUN_NAME="$RUN_NAME"
)

if [[ "$SHELL_ONLY" == true ]]; then
    RUN_ARGS+=(
        -e HISTFILE=/aider/.bash_history
        -e PROMPT_COMMAND='history -a'
        -e HISTCONTROL=ignoredups
        -e HISTSIZE=10000
        -e HISTFILESIZE=20000
    )
    echo ">>> Launching container shell (benchmark command will NOT run automatically)..."
    echo ">>> When ready, run inside the container:"
    echo "    $BENCHMARK_CMD"
    echo "    python3 benchmark/benchmark.py \$RUN_NAME --stats --exercises-dir polyglot-benchmark"
    $CONTAINER_RUNTIME run "${RUN_ARGS[@]}" aider-benchmark bash
    exit 0
fi

echo ">>> Running benchmark..."
echo "    Runtime:      $CONTAINER_RUNTIME"
echo "    Model:        openai/$MODEL"
echo "    Endpoint:     $CONTAINER_ENDPOINT"
echo "    Edit format:  $EDIT_FORMAT"
echo "    Tests:        ${NUM_TESTS:-all}"
echo "    Threads:      $THREADS"
echo "    Req timeout:  ${REQUEST_TIMEOUT:+${REQUEST_TIMEOUT}s }${REQUEST_TIMEOUT:-aider default (600s)}"
echo "    Reasoning:    ${REASONING_EFFORT:-server default}"
echo "    Run name:     $RUN_NAME"
echo "    Run dir:      $RUN_DIR"
echo ""

# Use || true for the curl connectivity check so a dead host-gateway doesn't
# kill the entire benchmark (it's just a diagnostic step anyway).
INNER_CMD="pip install -e '.[dev]' 2>/dev/null && echo '--- Verifying API connectivity ---' && (curl -sf ${CONTAINER_ENDPOINT%/v1}/v1/models || echo '[WARN] API connectivity check failed; benchmark will proceed if the host is reachable') && echo '' && echo '--- Starting benchmark ---' && python3 $BENCHMARK_CMD && echo '' && echo '--- Generating report ---' && python3 benchmark/benchmark.py \$RUN_NAME --new --stats --exercises-dir polyglot-benchmark 2>&1 | tee /run/stats.txt"

write_cmd "$CONTAINER_RUNTIME" run "${RUN_ARGS[@]}" \
    -w /aider \
    -e STATS_FILE=/run/stats.txt \
    aider-benchmark \
    bash -c "$INNER_CMD"

# Print only the YAML summary blocks aider emits after each test. A block
# starts at "- dirname:" and ends at the first blank line; the "costs:" line
# right after it is kept too. Lines starting with "--- " are progress markers
# from INNER_CMD. ANSI colour codes and CRs are stripped only for matching;
# lines are printed unchanged.
summary_filter() {
    awk '
        {
            plain = $0
            gsub(/\033\[[0-9;]*[A-Za-z]/, "", plain)
            gsub(/\r/, "", plain)
        }
        plain ~ /^- dirname:/ { in_block = 1; print ""; print; fflush(); next }
        in_block {
            print; fflush()
            if (plain ~ /^[[:space:]]*$/) { in_block = 0; after_block = 1 }
            next
        }
        after_block && plain ~ /^costs:/ { print; fflush(); after_block = 0; next }
        { after_block = 0 }
        plain ~ /^--- / { print; fflush() }
    '
}

if [[ "$VERBOSE" == true ]]; then
    $CONTAINER_RUNTIME run "${RUN_ARGS[@]}" \
        -w /aider \
        -e STATS_FILE=/run/stats.txt \
        aider-benchmark \
        bash -c "$INNER_CMD" \
        2>&1 | tee "$LOG_FILE"
else
    echo ">>> Showing YAML summaries only (full output: $LOG_FILE, use --verbose to stream it)"
    $CONTAINER_RUNTIME run "${RUN_ARGS[@]}" \
        -w /aider \
        -e STATS_FILE=/run/stats.txt \
        aider-benchmark \
        bash -c "$INNER_CMD" \
        2>&1 | tee "$LOG_FILE" | summary_filter
fi

# Copy aider's per-run artifact directory into the result dir for archival.
AIDER_RUN_ARTIFACTS="$AIDER_DIR/tmp.benchmarks/$RUN_NAME"
if [[ -d "$AIDER_RUN_ARTIFACTS" ]]; then
    mkdir -p "$RUN_DIR/tmp.benchmarks"
    cp -r "$AIDER_RUN_ARTIFACTS" "$RUN_DIR/tmp.benchmarks/" 2>/dev/null || true
fi

echo ""
echo ">>> Benchmark complete."
echo ">>> Run dir: $RUN_DIR"
echo ">>> Log:     $LOG_FILE"
if [[ -f "$STATS_FILE" ]]; then
    echo ">>> Stats:   $STATS_FILE"
    link_latest_result "$STATS_FILE" "$_bench_tag"
fi
echo ">>> Meta:    $META_FILE"
echo ">>> Cmd:     $CMD_FILE"
