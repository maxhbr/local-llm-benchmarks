#!/usr/bin/env bash
# Generate per-(producer, backend) benchmark TOML files from an OpenAI-compatible
# endpoint.
#
# Two source shapes are supported, selected by ENDPOINT_BACKEND:
#
#   litellm (default): queries /model/info; each model carries
#     .litellm_params.tags including a producer ("rtx5090"/"gfx1151") and a
#     backend ("cuda"/"vulkan"/"rocm"). One output file is produced per
#     (producer, backend) pair discovered among base-tagged models. Models
#     that are not tagged with either known producer are collected into a
#     single "others" file (benchmarks.<backend>.others.toml).
#
#   direct: queries /models (a plain llama-swap / llama-server host). The
#     producer and backend are not always present in the tags, so they must be
#     supplied via ENDPOINT_PRODUCER and ENDPOINT_BACKEND_LABEL. Models tagged
#     "base" are selected; if no model carries any tags at all, every model is
#     included.
#
# Output filename:
#     benchmarks.<ENDPOINT_BACKEND>.<producer>.<backend>.toml
#   (appends .variants when ENABLE_VARIANTS=true)
#
# Benchmarks: BENCHMARKS is the active list (comma-separated, default
# "llama-benchy, aider, tool-eval-bench, llmprobe").  "smoke" is not a
# selectable option: the runner always prepends it (and gates the rest on
# it).  The full set of selectable ids is
# ALL_BENCHMARKS below (matches the BENCHMARKS map in run_benchmarks.py,
# sans the implicit "smoke"); ids NOT in the active list are written as a
# "# remaining options:" comment line directly after the benchmarks array,
# so options stay visible without being enabled.
#
# Reasoning efforts: for each model the LiteLLM /model/info
# model_info.reasoning block (supported_efforts, default_effort, mandatory) or
# model_info.reasoning_effort_levels is written under the model as comments:
#     # reasoning efforts: low, high, max (default: high)
#     # reasoning_effort = ["low", "high", "max"]
# Uncomment the second line to run the model once per effort.  With
# ENABLE_REASONING_EFFORTS=true it is written active instead.
#
# Variants: each base model's variants (models tagged "variant" that also
# carry a tag naming the base, e.g. tags ["variant", "rtx5090", "cuda",
# "Qwen4-35B-A3B-UD-IQ4_XS", ...] belong to rtx5090:Qwen4-35B-A3B-UD-IQ4_XS)
# are written as commented-out "# name = ..." lines directly under the base
# model, so switching to a variant is a one-line edit.  Skipped in variants
# mode, where the variants are written as real entries instead.
# REASONING_INFO_URLS (space-separated LiteLLM /model/info URLs) adds extra
# sources; they only fill models that the main source has no data for.  An
# unreachable extra source is skipped with a warning.

set -euo pipefail

ENDPOINT_URL="${ENDPOINT_URL:-http://litellm.thing.wg0.maxhbr.local/v1}"
ENDPOINT_NAME="${ENDPOINT_NAME:-litellm.thing.wg0}"
ENDPOINT_BACKEND="${ENDPOINT_BACKEND:-litellm}"
ENABLE_VARIANTS="${ENABLE_VARIANTS:-false}"
ENDPOINT_PRODUCER="${ENDPOINT_PRODUCER:-}"
ENDPOINT_BACKEND_LABEL="${ENDPOINT_BACKEND_LABEL:-}"
API_KEY="${API_KEY:-EMPTY}"
OUTPUT_DIR_VALUE="${OUTPUT_DIR_VALUE:-./benchmarks}"
BENCHMARKS="${BENCHMARKS:-llama-benchy, aider, tool-eval-bench, llmprobe}"
ENABLE_REASONING_EFFORTS="${ENABLE_REASONING_EFFORTS:-false}"
REASONING_INFO_URLS="${REASONING_INFO_URLS:-}"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." &>/dev/null && pwd)"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}}"
mkdir -p "$OUT_DIR"

case "$ENDPOINT_BACKEND" in
    litellm) INFO_URL="${ENDPOINT_URL%/}/model/info" ;;
    direct)  INFO_URL="${ENDPOINT_URL%/}/models" ;;
    *)
        echo "Unknown ENDPOINT_BACKEND='${ENDPOINT_BACKEND}' (expected: litellm, direct)" >&2
        exit 2
        ;;
esac

tmpjson="$(mktemp)"
tmpextra="$(mktemp)"
trap 'rm -f "$tmpjson" "$tmpextra"' EXIT

echo "Fetching model info from ${INFO_URL}..." >&2
curl -fsS "$INFO_URL" -o "$tmpjson"

# ---------------------------------------------------------------------------
# Reasoning efforts per model name
# ---------------------------------------------------------------------------
# Emits one \x1f-separated line per model: name, efforts (comma list, canonical order),
# default effort, mandatory flag.  Deployments sharing a model_name are merged
# (union of efforts).  Plain /models responses (direct) yield nothing.
reasoning_tsv() {
    jq -r '
        def order: ["none","minimal","low","medium","high","xhigh","max"];
        def rank($e): (order | index($e)) // 99;
        [ (.data // [])[]
          | select(.model_name != null and .model_info != null)
          | .model_info as $mi
          | {
              name: .model_name,
              efforts: ($mi.reasoning.supported_efforts // $mi.reasoning_effort_levels // []),
              default: ($mi.reasoning.default_effort // $mi.default_reasoning_effort // ""),
              mandatory: ($mi.reasoning.mandatory // false)
            }
          | select((.efforts | length) > 0 or .mandatory)
        ]
        | group_by(.name)[]
        | {
            name: .[0].name,
            efforts: ([.[].efforts[]] | unique | sort_by(rank(.))),
            default: ([.[].default | select(. != "")] | first // ""),
            mandatory: (any(.[]; .mandatory))
          }
        | [.name, (.efforts | join(",")), .default, (.mandatory | tostring)]
        | join("\u001f")
    ' "$1"
}

# ---------------------------------------------------------------------------
# Variants per base model
# ---------------------------------------------------------------------------
# Emits one \x1f-separated line per model: base name, variant name.  A variant
# is tagged "variant" plus a tag equal to the base model's id without its
# "<producer>:" prefix (and shares the producer tag with the base).
declare -A VARIANTS_OF=()
load_variants() {
    local base variant sep=$'\x1f'
    while IFS=$'\t' read -r base variant; do
        [[ -z "$base" ]] && continue
        VARIANTS_OF["$base"]+="${VARIANTS_OF["$base"]:+$sep}${variant}"
    done < <(
        jq -r '
            def tags: (.litellm_params.tags // .tags // []);
            def name: (.model_name // .id);
            .data as $d
            | [ $d[] | select((tags | index("base")) != null) | {name: name, tags: tags} ] as $bases
            | $d[]
            | select((tags | index("variant")) != null)
            | . as $v
            | ($v | tags) as $vt
            | [ $bases[]
                | . as $b
                | select(($vt | index($b.name | sub("^[^:]*:"; ""))) != null)
                | select(any(["rtx5090", "gfx1151"][];
                      . as $p
                      | (($b.tags | index($p)) != null) and (($vt | index($p)) != null)))
              ] | .[0] as $base
            | select($base != null)
            | "\($base.name)\t\($v | name)"
        ' "$1" | sort -u
    )
}

# Print the commented-out "# name = ..." variant lines for $1.
variant_lines() {
    local m="$1" v IFS=$'\x1f'
    [[ -z "${VARIANTS_OF[$m]:-}" ]] && return 0
    read -r -a v_arr <<<"${VARIANTS_OF[$m]}"
    for v in "${v_arr[@]}"; do
        printf '  # name = "%s"\n' "$v"
    done
}

declare -A REASONING_EFFORTS=() REASONING_DEFAULT=() REASONING_MANDATORY=()
load_reasoning() {
    local name efforts default mandatory
    # \x1f separator: tabs are IFS whitespace, so read would merge empty fields.
    while IFS=$'\x1f' read -r name efforts default mandatory; do
        [[ -z "$name" || -n "${REASONING_MANDATORY[$name]:-}" ]] && continue
        REASONING_EFFORTS[$name]="$efforts"
        REASONING_DEFAULT[$name]="$default"
        REASONING_MANDATORY[$name]="$mandatory"
    done < <(reasoning_tsv "$1")
}

load_variants "$tmpjson"

if [[ "$ENDPOINT_BACKEND" == "litellm" ]]; then
    load_reasoning "$tmpjson"
fi
for url in $REASONING_INFO_URLS; do
    echo "Fetching reasoning info from ${url}..." >&2
    if curl -fsS --max-time 15 "$url" -o "$tmpextra"; then
        load_reasoning "$tmpextra"
    else
        echo "WARN: could not fetch ${url}; skipping it" >&2
    fi
done
echo "Reasoning info found for ${#REASONING_MANDATORY[@]} model(s)" >&2

# Print the reasoning comment (and optional reasoning_effort line) for $1.
reasoning_lines() {
    local m="$1"
    [[ -z "${REASONING_MANDATORY[$m]:-}" ]] && return 0
    local efforts="${REASONING_EFFORTS[$m]}" default="${REASONING_DEFAULT[$m]}"
    if [[ -z "$efforts" ]]; then
        printf '  # reasoning: always on, no effort levels\n'
        return 0
    fi
    local note="${efforts//,/, }"
    [[ -n "$default" ]] && note+=" (default: ${default})"
    [[ "${REASONING_MANDATORY[$m]}" == "true" ]] && note+=" (reasoning always on)"
    printf '  # reasoning efforts: %s\n' "$note"
    local arr="[\"${efforts//,/\", \"}\"]"
    if [[ "$ENABLE_REASONING_EFFORTS" == "true" ]]; then
        printf '  reasoning_effort = %s\n' "$arr"
    else
        printf '  # reasoning_effort = %s\n' "$arr"
    fi
}

# Convert "a, b, c" -> TOML array literal: ["a", "b", "c"]
benchmarks_toml_array() {
    local raw="$1"
    local IFS=','
    local -a parts
    read -r -a parts <<<"$raw"
    local out="["
    local first=1
    for p in "${parts[@]}"; do
        p="${p#"${p%%[![:space:]]*}"}"
        p="${p%"${p##*[![:space:]]}"}"
        [[ -z "$p" ]] && continue
        if (( first )); then
            out+="\"$p\""
            first=0
        else
            out+=", \"$p\""
        fi
    done
    out+="]"
    printf '%s' "$out"
}

# Trim + split "a, b, c" into one id per line.
benchmarks_iter() {
    local raw="$1"
    local IFS=','
    local -a parts
    local p
    read -r -a parts <<<"$raw"
    for p in "${parts[@]}"; do
        p="${p#"${p%%[![:space:]]*}"}"
        p="${p%"${p##*[![:space:]]*}"}"
        [[ -n "$p" ]] && printf '%s\n' "$p"
    done
    return 0
}

# Full set of selectable benchmark ids known to run_benchmarks.py's BENCHMARKS
# map (verify with `run_benchmarks.py --list-benchmarks`).  "smoke" is
# deliberately absent: the runner always runs it and gates the others on it.
ALL_BENCHMARKS=(agent-bench aider llama-benchy terminal-bench tool-eval-bench llmprobe)

# Print the "# remaining options:" comment line for the ids that are NOT in the
# given comma-separated active list.  Empty string when every option is active.
benchmarks_options_comment() {
    local active p
    active="$(benchmarks_iter "$1")"
    local -a remaining=()
    for p in "${ALL_BENCHMARKS[@]}"; do
        grep -qxF -- "$p" <<<"$active" || remaining+=("$p")
    done
    if (( ${#remaining[@]} == 0 )); then
        printf '%s' ""
    else
        local out="# remaining options:"
        local first=1
        for p in "${remaining[@]}"; do
            if (( first )); then
                out+=" \"$p\""
                first=0
            else
                out+=", \"$p\""
            fi
        done
        printf '%s' "$out"
    fi
}

BENCHMARKS_ARRAY="$(benchmarks_toml_array "$BENCHMARKS")"
# Kept unselected options visible in the written files as a comment line.
BENCHMARKS_OPTIONS_COMMENT="$(benchmarks_options_comment "$BENCHMARKS")"

# Model filter: restrict to "base" tagged models, or all models for variants.
if $ENABLE_VARIANTS; then
    VARIANT_FILTER_DESC="all models (variants)"
else
    VARIANT_FILTER_DESC='litellm_params.tags contains "base"'
fi

write_toml() {
    # $1 out_label   - filename segment after "benchmarks.${ENDPOINT_BACKEND}."
    #                 (e.g. "rtx5090.cuda" or "others")
    # $2 producer    - shown in the header comment
    # $3 backend     - shown in the header comment
    # $4 filter_desc - shown in the header comment
    local out_label="$1" producer="$2" backend="$3" filter_desc="$4"
    shift 4
    local -a models=("$@")
    local variants_suffix=""
    if $ENABLE_VARIANTS; then
        variants_suffix=".variants"
    fi
    local out_file="${OUT_DIR}/benchmarks.${ENDPOINT_BACKEND}.${out_label}${variants_suffix}.toml"

    echo "Writing ${out_file} (${#models[@]} models)" >&2
    {
        printf '# Auto-generated by scripts/generate-benchmarks-toml.sh\n'
        printf '# Endpoint backend: %s\n' "$ENDPOINT_BACKEND"
        printf '# Producer: %s   Backend: %s\n' "$producer" "$backend"
        printf '# Source: %s\n' "$INFO_URL"
        printf '# Filter: %s\n\n' "$filter_desc"
        printf 'output_dir = "%s"\n\n' "$OUTPUT_DIR_VALUE"
        printf '[[endpoints]]\n'
        printf 'name       = "%s"\n' "$ENDPOINT_NAME"
        printf 'url        = "%s"\n' "$ENDPOINT_URL"
        printf 'api_key    = "%s"\n' "$API_KEY"
        printf 'benchmarks = %s\n' "$BENCHMARKS_ARRAY"
        if [[ -n "$BENCHMARKS_OPTIONS_COMMENT" ]]; then
            printf '%s\n' "$BENCHMARKS_OPTIONS_COMMENT"
        fi
        printf '\n'
        for m in "${models[@]}"; do
            printf '  [[endpoints.models]]\n'
            printf '  name = "%s"\n' "$m"
            # Direct endpoints serve raw model ids with no producer tag, so add a
            # producer-prefixed alias.  Per-model output dirs are driven off the
            # alias (after slugifying ':' -> '-'), so they line up with the
            # litellm/vllm routes, which name models "<producer>:<id>".
            if [[ "$ENDPOINT_BACKEND" == "direct" ]]; then
                printf '  alias = "%s:%s"\n' "$producer" "$m"
            fi
            if ! $ENABLE_VARIANTS; then
                variant_lines "$m"
            fi
            reasoning_lines "$m"
        done
    } >"$out_file"
}

if [[ "$ENDPOINT_BACKEND" == "litellm" ]]; then
    # Discover (producer, backend) pairs present among filtered models.
    mapfile -t pairs < <(
        jq -r --argjson enable_variants "$ENABLE_VARIANTS" '
            .data[]
            | select($enable_variants or (.litellm_params.tags | index("base")))
            | .litellm_params.tags as $t
            | ( ["rtx5090","gfx1151"] | map(select(. as $p | $t | index($p))) | .[0] ) as $producer
            | ( ["cuda","vulkan","rocm"] | map(select(. as $b | $t | index($b))) | .[0] ) as $backend
            | select($producer != null and $backend != null)
            | "\($producer)\t\($backend)"
        ' "$tmpjson" | sort -u
    )

    # Models that don't belong to a known producer (rtx5090/gfx1151) go into a
    # single "others" bucket.  In base mode a model counts as canonical when it
    # is not tagged "variant" or "alias"; this also picks up untagged entries
    # (e.g. cloud-API or direct-server models that carry no kind tag at all).
    mapfile -t others < <(
        jq -r --argjson enable_variants "$ENABLE_VARIANTS" '
            .data[]
            | (.litellm_params.tags // []) as $t
            | select(
                ($enable_variants or (($t | index("variant") | not) and ($t | index("alias") | not)))
                and (($t | index("rtx5090")) | not)
                and (($t | index("gfx1151")) | not)
              )
            | .model_name
        ' "$tmpjson" | sort -u
    )

    if [[ ${#pairs[@]} -eq 0 && ${#others[@]} -eq 0 ]]; then
        echo "No models found." >&2
        exit 1
    fi

    for pair in "${pairs[@]}"; do
        producer="${pair%%	*}"
        backend="${pair##*	}"

        mapfile -t models < <(
            jq -r --arg producer "$producer" --arg backend "$backend" --argjson enable_variants "$ENABLE_VARIANTS" '
                .data[]
                | select($enable_variants or (.litellm_params.tags | index("base")))
                | select(.litellm_params.tags | index($producer))
                | select(.litellm_params.tags | index($backend))
                | .model_name
            ' "$tmpjson" | sort -u
        )
        [[ ${#models[@]} -eq 0 ]] && continue

        write_toml "${producer}.${backend}" "$producer" "$backend" \
            "${VARIANT_FILTER_DESC} + \"${producer}\" + \"${backend}\"" \
            "${models[@]}"
    done

    if [[ ${#others[@]} -gt 0 ]]; then
        if $ENABLE_VARIANTS; then
            others_filter='all models (variants) + not "rtx5090" + not "gfx1151"'
        else
            others_filter='canonical (not "variant", not "alias") + not "rtx5090" + not "gfx1151"'
        fi
        write_toml "others" "others" "(mixed)" "$others_filter" "${others[@]}"
    else
        echo "No 'others' models found, skipping others file." >&2
    fi

else
    # direct: producer/backend can't be discovered reliably, so require them.
    if [[ -z "$ENDPOINT_PRODUCER" || -z "$ENDPOINT_BACKEND_LABEL" ]]; then
        echo "ENDPOINT_BACKEND=direct requires ENDPOINT_PRODUCER and ENDPOINT_BACKEND_LABEL" >&2
        exit 2
    fi

    has_tags="$(jq '[.data[] | select(has("tags")) | .tags // [] | length] | add // 0' "$tmpjson")"

    if $ENABLE_VARIANTS; then
        mapfile -t models < <(
            jq -r '.data[].id' "$tmpjson" | sort -u
        )
        filter_desc="all models (variants)"
    elif [[ "$has_tags" -gt 0 ]]; then
        mapfile -t models < <(
            jq -r '.data[] | select((.tags // []) | index("base")) | .id' "$tmpjson" | sort -u
        )
        filter_desc="tags contains \"base\""
    else
        echo "WARN: direct backend has no tags — skipping non-variants file (use --variants to include all models)" >&2
        echo "Done." >&2
        exit 0
    fi

    if [[ ${#models[@]} -eq 0 ]]; then
        echo "No models found." >&2
        exit 1
    fi

    write_toml "${ENDPOINT_PRODUCER}.${ENDPOINT_BACKEND_LABEL}" "$ENDPOINT_PRODUCER" "$ENDPOINT_BACKEND_LABEL" "$filter_desc" "${models[@]}"
fi

echo "Done." >&2
