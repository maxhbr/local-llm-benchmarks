#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

AIDER_REPO="https://github.com/Aider-AI/aider.git"
POLYGLOT_REPO="https://github.com/Aider-AI/polyglot-benchmark.git"

# Pinned revisions so benchmark results stay comparable across runs.
# Without these, a fresh clone (or a re-run after 'rm -rf work/') silently
# benchmarks a DIFFERENT aider: different prompts, model settings, and
# harness code — invalidating any comparison with earlier results.
# Bump deliberately with a commit that says why.
AIDER_REV="5dc9490bb35f9729ef2c95d00a19ccd30c26339c"   # v0.86.3.dev-53 (2026-05-22); state of the 2026-12-08..10 runs
POLYGLOT_REV="7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f" # (2024-12-22) upstream head; exercises must never drift

# pip/uv pins, mirroring requirements/requirements-dev.txt at AIDER_REV.
# The upstream Dockerfile installs the LATEST pip, then the next layer lets
# uv reinstall pip==26.0.1 — a fresh build can yield a half-replaced pip
# tree (ImportError: get_runnable_pip) that kills every run at startup.
PIP_PIN="pip==26.0.1"
UV_PIN="uv==0.10.11"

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
  --skip-preflight          Skip the container toolchain preflight (jest/cargo/go/...)
  --no-watchdog             Disable the mid-run harness-failure watchdog

Harness sanity:
  Before the benchmark starts, a preflight canary runs inside the container
  (an end-to-end jest test and an end-to-end cargo test, plus toolchain
  presence checks). A broken container image would otherwise silently fail
  every javascript/rust exercise — see benchmarks/*/aider/*/run.log of the
  2026-12-09 effort runs ('jest: not found', 'failed to join paths from
  $LD_LIBRARY_PATH'), which poisoned those results. During the run, a
  watchdog scans the log for those signatures every 60s and aborts early.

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
SKIP_PREFLIGHT=false
NO_WATCHDOG=false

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
        --skip-preflight)     SKIP_PREFLIGHT=true; shift ;;
        --no-watchdog)        NO_WATCHDOG=true; shift ;;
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

if [[ ! -d "$AIDER_DIR/.git" ]]; then
    echo ">>> Cloning aider repository..."
    git clone "$AIDER_REPO" "$AIDER_DIR"
fi

# Idempotent pin: a clone landing on a different rev (new clone, upstream
# reset, ...) is checked out to AIDER_REV so every run uses the same aider.
_aider_cur_rev="$(git -C "$AIDER_DIR" rev-parse HEAD 2>/dev/null || true)"
if [[ "$_aider_cur_rev" != "$AIDER_REV" ]]; then
    echo ">>> Checking out pinned aider rev ${AIDER_REV:0:10} (was ${_aider_cur_rev:0:10})..."
    git -C "$AIDER_DIR" fetch --all --tags >/dev/null 2>&1 || true
    git -C "$AIDER_DIR" checkout --detach "$AIDER_REV"
fi

mkdir -p "$AIDER_DIR/tmp.benchmarks"

if [[ ! -d "$POLYGLOT_DIR/.git" ]]; then
    echo ">>> Cloning polyglot-benchmark repository..."
    git clone "$POLYGLOT_REPO" "$POLYGLOT_DIR"
fi
_polyglot_cur_rev="$(git -C "$POLYGLOT_DIR" rev-parse HEAD 2>/dev/null || true)"
if [[ "$_polyglot_cur_rev" != "$POLYGLOT_REV" ]]; then
    echo ">>> Checking out pinned polyglot rev ${POLYGLOT_REV:0:10} (was ${_polyglot_cur_rev:0:10})..."
    git -C "$POLYGLOT_DIR" fetch --all --tags >/dev/null 2>&1 || true
    git -C "$POLYGLOT_DIR" checkout --detach "$POLYGLOT_REV"
fi

# Same pin inside the Dockerfile: replace the unpinned 'pip3 install
# --upgrade pip uv' with the requirements-dev versions (no-op if already
# pinned). Applied to the working tree every run, so it survives re-clones.
if grep -q -- '--upgrade pip uv' "$AIDER_DIR/benchmark/Dockerfile" 2>/dev/null; then
    echo ">>> Pinning pip/uv in benchmark/Dockerfile to requirements-dev.txt versions ($PIP_PIN / $UV_PIN)..."
    sed -i "s|pip3 install --no-cache-dir --upgrade pip uv|pip3 install --no-cache-dir \"$PIP_PIN\" \"$UV_PIN\"|" \
        "$AIDER_DIR/benchmark/Dockerfile"
fi

# --- Stale image detection -------------------------------------------
# The image bakes 'COPY . /aider' at build time, so it must be rebuilt
# whenever the pinned rev (or the pip/uv pins) changes. Record both in an
# OCI label at build time and compare on every run: a mismatched image is
# rebuilt automatically instead of failing the benchmark run with a broken
# toolchain (a stale, broken image is exactly what poisoned the 2026-12-10
# 16:18-16:36 runs: pip crashed at startup with its stderr discarded).
IMAGE_PIN="aider-rev=$AIDER_REV;pip-uv=$PIP_PIN,$UV_PIN"
IMAGE_STALE=false
if $CONTAINER_RUNTIME image inspect aider-benchmark >/dev/null 2>&1; then
    _image_pins="$("$CONTAINER_RUNTIME" image inspect aider-benchmark --format '{{ index .Config.Labels "org.local-llm-benchmarks.pins" }}' 2>/dev/null || true)"
    if [[ "$_image_pins" != "$IMAGE_PIN" ]]; then
        echo ">>> Image is stale (pins differ):"
        echo "      image:  ${_image_pins:-<no pin label — image predates pinning>}"
        echo "      wanted: $IMAGE_PIN"
        IMAGE_STALE=true
    fi
else
    IMAGE_STALE=true
fi

if [[ "$IMAGE_STALE" == true || "$REBUILD" == true ]]; then
    if [[ "$REBUILD" == true && "$IMAGE_STALE" != true ]]; then
        echo ">>> Building container image (--rebuild requested)..."
    else
        echo ">>> Building container image..."
    fi
    $CONTAINER_RUNTIME build \
        --label "org.local-llm-benchmarks.pins=$IMAGE_PIN" \
        --file "$AIDER_DIR/benchmark/Dockerfile" \
        -t aider-benchmark \
        "$AIDER_DIR"
else
    echo ">>> Container image up to date (pins match)."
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

# --- Harness sanity: container toolchain preflight -------------------------
#
# A broken container image fails silently at the MODEL'S expense: every
# javascript exercise dies with `sh: 1: jest: not found` (250+ times in the
# 2026-12-09 effort runs), every rust exercise with
#   `error: failed to join paths from \`$LD_LIBRARY_PATH\` together`.
# The model burns both attempts "fixing" an unfixable environment and the
# run reports 0% for those languages — poisoning multi-hour benchmarks.
# This canary exercises the real test paths end-to-end BEFORE the benchmark
# starts, so a broken image aborts in ~1 minute instead of after 6 hours.
# It uses the same mounts as the real run so it tests what will actually run.
preflight_check() {
    echo ">>> Running container toolchain preflight (canary) ..."
    echo "    (skip with --skip-preflight)"

    local preflight_rc=0
    local PREFLIGHT_TMP
    PREFLIGHT_TMP="$(mktemp -d)"

    # Self-check: the canary body below is passed as a single-quoted
    # 'bash -c' argument, so any single quote inside it terminates the
    # string early and podman re-splits the rest as container args (a past
    # revision shipped exactly that bug: an error message quoting
    # "pip install -e .[dev]" produced
    #   "install: -c: line 47: unexpected EOF while looking for matching `\"'").
    # Guard against both failure modes before starting the container.
    local _canary_body _canary_start _canary_end
    _canary_start="$(grep -n "^        bash -c '" "$0" | head -1 | cut -d: -f1)"
    _canary_end="$(grep -n "^        ' || preflight_rc=\$?" "$0" | head -1 | cut -d: -f1)"
    _canary_body="$(sed -n "$(($_canary_start + 1)),$(($_canary_end - 1))p" "$0")"
    if grep -q -- "'" <<<"$_canary_body"; then
        echo "PREFLIGHT-SELFTEST-FAIL: the canary body in $0 contains a single quote —" >&2
        echo "it would terminate the outer 'bash -c' quoting and re-split as container args." >&2
        return 1
    fi
    if ! bash -n <<<"$_canary_body" 2>/dev/null; then
        echo "PREFLIGHT-SELFTEST-FAIL: the canary body in $0 does not parse as bash." >&2
        return 1
    fi

    # Same shape as the real RUN_ARGS below, so the canary exercises the
    # actual mount situation (e.g. an $AIDER_DIR overlay shadowing tools).
    $CONTAINER_RUNTIME run --rm \
        --memory=12g --memory-swap=12g \
        $HOST_GATEWAY_FLAG \
        -v "$AIDER_DIR":/aider \
        -v "$AIDER_DIR/tmp.benchmarks":/benchmarks \
        -v "$PREFLIGHT_TMP":/run \
        -w /tmp \
        aider-benchmark \
        bash -c '
            rc=0

            canary_js() {
                local d; d="$(mktemp -d)"; cd "$d"
                # Mirror npm-test.sh: symlink the image-global node_modules
                ln -s /npm-install/node_modules . 2>/dev/null
                ln -s /npm-install/package-lock.json . 2>/dev/null
                cat > package.json <<"PKG"
{"name":"canary","scripts":{"test":"jest"},"devDependencies":{"jest":"^29"}}
PKG
                cat > canary.spec.js <<"JS"
test("canary", () => { expect(1 + 1).toBe(2); });
JS
                npm test --silent >/dev/null 2>&1
            }

            canary_rust() {
                local d; d="$(mktemp -d)"; cd "$d"
                cat > Cargo.toml <<"CARGO"
[package]
name = "canary"
version = "0.1.0"
edition = "2021"
CARGO
                mkdir -p src tests
                echo "pub fn add(a: u32, b: u32) -> u32 { a + b }" > src/lib.rs
                cat > tests/canary.rs <<"RS"
#[test]
fn canary() { assert_eq!(canary::add(1, 1), 2); }
RS
                cargo test --quiet >/dev/null 2>&1
            }

            # 1. toolchain presence (fast, precise error messages)
            for tool in node npm cargo go python3 cmake; do
                if ! command -v "$tool" >/dev/null 2>&1; then
                    echo "PREFLIGHT-FAIL: $tool not found in PATH"
                    rc=1
                fi
            done
            if [[ ! -d /npm-install/node_modules ]]; then
                echo "PREFLIGHT-FAIL: /npm-install/node_modules missing — the image lost its jest install (Dockerfile npm install step)"
                rc=1
            fi
            if ! pip --version >/dev/null 2>&1; then
                echo "PREFLIGHT-FAIL: pip is broken — the runtime pip install -e .[dev] would crash (observed: half-replaced pip tree, ImportError: get_runnable_pip)"
                rc=1
            else
                echo "PREFLIGHT-OK:   pip is functional"
            fi

            # 2. end-to-end canaries (the exact failure modes seen in the wild)
            if ! canary_js; then
                echo "PREFLIGHT-FAIL: jest canary failed — every javascript exercise would die with: jest: not found"
                rc=1
            else
                echo "PREFLIGHT-OK:   jest canary passed"
            fi
            if ! canary_rust; then
                echo "PREFLIGHT-FAIL: cargo canary failed — every rust exercise would die with: failed to join paths from LD_LIBRARY_PATH"
                rc=1
            else
                echo "PREFLIGHT-OK:   cargo canary passed"
            fi
            exit $rc
        ' || preflight_rc=$?

    rm -rf "$PREFLIGHT_TMP"

    if [[ "$preflight_rc" != 0 ]]; then
        echo "" >&2
        echo "=======================================================================" >&2
        echo "PREFLIGHT FAILED — the benchmark container's test toolchain is broken." >&2
        echo "Running now would silently fail every affected exercise and" >&2
        echo "poison the results (this exact failure corrupted the 2026-12-09" >&2
        echo "reasoning-effort aider runs: javascript 0%, rust 0% vs ~60% for" >&2
        echo "the healthy 2026-12-08 baseline)." >&2
        echo "" >&2
        echo "Fix: rebuild the image with --rebuild (or 'podman build -t aider-benchmark $AIDER_DIR')," >&2
        echo "then re-run. Use --skip-preflight to ignore this check." >&2
        echo "=======================================================================" >&2
        return 1
    fi
    echo ">>> Preflight OK."
}

if [[ "$SKIP_PREFLIGHT" == false && "$SHELL_ONLY" == false ]]; then
    preflight_check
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
INNER_CMD="pip install -e '.[dev]' >/tmp/pip-install.log 2>&1 || { echo '--- pip install -e .[dev] FAILED ---'; tail -40 /tmp/pip-install.log; exit 1; } && echo '--- Verifying API connectivity ---' && (curl -sf ${CONTAINER_ENDPOINT%/v1}/v1/models || echo '[WARN] API connectivity check failed; benchmark will proceed if the host is reachable') && echo '' && echo '--- Starting benchmark ---' && python3 $BENCHMARK_CMD && echo '' && echo '--- Generating report ---' && python3 benchmark/benchmark.py \$RUN_NAME --new --stats --exercises-dir polyglot-benchmark 2>&1 | tee /run/stats.txt"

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

# --- Harness sanity: mid-run watchdog --------------------------------------
#
# The preflight catches a broken image up front, but a toolchain can also
# break mid-run (OOM eviction, pruned layers between runs, a volume mount
# shadowing /npm-install). The watchdog greps the log for the two observed
# failure signatures every 60s; on the first hit it kills the container so
# a poisoned run stops burning GPU-hours. The model CANNOT fix these errors
# (they are environmental), so every further exercise would fail too.
watchdog_signatures=(
    'jest: not found'
    'failed to join paths from `$LD_LIBRARY_PATH`'
)

watchdog_scan() {
    local log="$1"
    local sig
    for sig in "${watchdog_signatures[@]}"; do
        if grep -qF "$sig" "$log" 2>/dev/null; then
            echo "$sig"
            return 0
        fi
    done
    return 1
}

start_watchdog() {
    # $1: log file, $2: container name
    _WD_LOG="$1" _WD_CONTAINER="$2"
    (
        while sleep 60; do
            hit="$(watchdog_scan "$_WD_LOG")" || continue
            {
                echo ""
                echo "===================================================================" >&2
                echo "WATCHDOG: harness failure signature detected:" >&2
                echo "  $hit" >&2
                echo "The benchmark container is broken; every affected exercise" >&2
                echo "is failing for ENVIRONMENTAL reasons the model cannot fix." >&2
                echo "Aborting the run early — rebuild the image (--rebuild) and retry." >&2
                echo "===================================================================" >&2
            }
            # best-effort kill: the attached `podman/docker run` below dies
            # with the container, the pipeline exits non-zero, and the main
            # script proceeds to the post-run scan and exits with that code.
            "$CONTAINER_RUNTIME" rm -f "$_WD_CONTAINER" >/dev/null 2>&1
            exit 3
        done
    ) &
    WATCHDOG_PID=$!
}

stop_watchdog() {
    if [[ -n "${WATCHDOG_PID:-}" ]]; then
        kill "$WATCHDOG_PID" 2>/dev/null || true
        wait "$WATCHDOG_PID" 2>/dev/null || true
        WATCHDOG_PID=""
    fi
}

trap stop_watchdog EXIT

# --rm gives no stable name; name the container so the watchdog can kill it.
_CONTAINER_NAME="aider-benchmark-$(basename "$RUN_DIR")-$$"

RUN_ARGS+=(
    --name "$_CONTAINER_NAME"
)

if [[ "$NO_WATCHDOG" == true ]]; then
    echo ">>> Watchdog disabled (--no-watchdog) — harness failures will only be reported after the run."
else
    start_watchdog "$LOG_FILE" "$_CONTAINER_NAME"
fi

BENCH_RC=0
if [[ "$VERBOSE" == true ]]; then
    $CONTAINER_RUNTIME run "${RUN_ARGS[@]}" \
        -w /aider \
        -e STATS_FILE=/run/stats.txt \
        aider-benchmark \
        bash -c "$INNER_CMD" \
        2>&1 | resilient_tee "$LOG_FILE" || BENCH_RC=$?
else
    echo ">>> Showing YAML summaries only (full output: $LOG_FILE, use --verbose to stream it)"
    $CONTAINER_RUNTIME run "${RUN_ARGS[@]}" \
        -w /aider \
        -e STATS_FILE=/run/stats.txt \
        aider-benchmark \
        bash -c "$INNER_CMD" \
        2>&1 | resilient_tee "$LOG_FILE" | summary_filter || BENCH_RC=$?
fi
stop_watchdog

# --- Harness sanity: post-run signature scan -------------------------------
# Even with the watchdog, a signature can slip in during the last 60s window.
# Surface it loudly so the results are not trusted blindly (meta.json does
# NOT record harness health — check this warning before comparing runs).
post_run_scan() {
    local hit count
    for sig in "${watchdog_signatures[@]}"; do
        count="$(grep -cF "$sig" "$LOG_FILE" 2>/dev/null || true)"
        if [[ "${count:-0}" != 0 ]]; then
            echo ""
            echo "===================================================================" >&2
            echo "WARNING: harness failure signature in the results:" >&2
            echo "  '$sig' occurred ${count}x in $LOG_FILE" >&2
            echo "The affected exercises failed for ENVIRONMENTAL reasons. The" >&2
            echo "pass rates of those languages are INVALID — do not compare this" >&2
            echo "run against a healthy run without excluding them." >&2
            echo "===================================================================" >&2
        fi
    done
}
post_run_scan

if [[ "$BENCH_RC" != 0 ]]; then
    echo ">>> Benchmark exited non-zero (rc=$BENCH_RC)." >&2
    exit "$BENCH_RC"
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
