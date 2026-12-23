# local-llm-benchmarks

A harness for benchmarking locally served LLMs (llama.cpp, vLLM, LM Studio,
LiteLLM, …) through their OpenAI-compatible API, plus a dashboard that turns
the raw results into comparable tables and charts.

**Live dashboard:** <https://maxhbr.github.io/local-llm-benchmarks/>
(published by the [Pages workflow](.github/workflows/pages.yml) on every push
to `main`)

The point is comparability: the same five benchmark suites, run the same way,
against every model/engine/quantization combination, collected under
[`benchmarks/`](benchmarks/) so runs can be diffed across models, GPUs,
serving stacks and quantizations over time.

## Benchmark suites

| suite | what it measures |
| --- | --- |
| [smoke](scripts/run_benchmarks.py) | cheap liveness probe; always runs first and gates the model's other benchmarks |
| [llama-benchy](scripts/llama-benchy-benchmarks.sh) | llama-bench-style throughput (pp/tg, single- and multi-request) |
| [aider](scripts/aider-polyglot-benchmarks.sh) | agentic coding on the Aider polyglot suite, in a Docker container ([notes](aider-polyglot-benchmarks.README.md)) |
| [terminal-bench](scripts/terminal-bench-benchmarks.sh) | terminal/agentic tasks via Harbor |
| [tool-eval-bench](scripts/tool-eval-bench-benchmarks.sh) | tool-call *quality* over 69 deterministic multi-turn scenarios, plus an optional throughput sweep |
| [llmprobe](scripts/llmprobe_bench.py) | API compatibility and model capability probing ([notes](llmprobe.README.md)) |

## Running

Everything is driven from a TOML config that lists endpoints, models and the
suites to run per model:

```toml
output_dir = "./benchmarks"

[[endpoints]]
name       = "local"
url        = "http://localhost:8080/v1"
api_key    = "EMPTY"
benchmarks = ["llama-benchy", "aider", "tool-eval-bench", "llmprobe"]

  [[endpoints.models]]
  name  = "Qwen3.8-27B-Q8_0"
  alias = "rtx5090-Qwen3.8-27B-Q8_0"   # friendlier name for output dirs
```

Then, with Nix (the easiest route — every driver gets the runtime it needs):

```bash
nix run . -- --config my-benchmarks.toml            # everything in the config
nix run . -- --config my-benchmarks.toml --dry-run  # show the plan
nix run . -- --config my-benchmarks.toml --only aider --model Qwen3.8-27B-Q8_0
```

or without Nix, with `python3` (≥ 3.11), `uv`, `git`, `curl` and (for aider)
Docker/Podman on the PATH:

```bash
python3 scripts/run_benchmarks.py --config my-benchmarks.toml
```

When a `[[endpoints]]` section lists no models, the harness queries the
endpoint's `/v1/models` and benchmarks every model it reports. An implicit
`smoke` job runs first for each model; if it fails, that model's remaining
benchmarks are skipped for the run. Models can also declare a
`start_command`, so a benchmark config can bring up (and tear down) a
container engine per model — see [benchmarks.launchers.toml](benchmarks.launchers.toml).

Results land under `benchmarks/<alias>/<suite>/<timestamp>/`, plus a run
summary under `benchmarks/_run-summaries/`. Use `just push` to commit
`benchmarks/` and publish a new dashboard.

## Dashboard

The dashboard in [`app/`](app/) is a buildless static SPA over the derived
files in `benchmarks/`: no bundler, no build step, the browser loads the
files as they are. Regenerating the derived files and serving it with live
reload is one command:

```bash
nix run .#serve          # or: just serve
```

Seven generators (all in [`scripts/`](scripts/), stdlib-only) derive the
files the dashboard reads — `datasets.json`, `aider-pertest.json`,
`llama-benchy.csv`, `find-fastest.md` and the tool-eval / llmprobe
scoreboard manifests:

```bash
scripts/benchmarks.update.sh --no-serve
```

The same regeneration plus staging happens in CI
([.github/workflows/pages.yml](.github/workflows/pages.yml)) to publish the
dashboard to GitHub Pages on every push to `main`. Raw `run.log` files are
excluded from the published site (they dominate the repo's size and are never
fetched by the dashboard), so the llmprobe "run log" artifact links 404 there.

## Layout

```
app/                     dashboard frontend (index.html, js/, styles.css)
scripts/                 benchmark drivers + the derived-file generators
lib/                     shared driver helpers
benchmarks/              raw + derived results, one dir per model alias
benchmarks.launchers.toml  example config that starts container engines per model
tests/                   node --test / pytest suites for dashboard and generators
```

## Tests

```bash
node --test tests/*.js   # dashboard (loads the real sources)
pytest tests/            # generators + llmprobe runner
```
