#!/usr/bin/env python3
"""Single entrypoint that runs a configured matrix of (endpoint, model, benchmark).

Reads a TOML config that lists the OpenAI-compatible endpoints, the models to
test on each endpoint, and which benchmarks to run for each model.  Each
benchmark is invoked as a subprocess (one of the existing driver scripts in
this repo) and run in continue-on-failure mode.  A tiny "smoke" liveness
check always runs first, for every model (it is implicit, no need to list it
in the TOML); when it fails, the model's remaining benchmarks are skipped
(shown as SKIP in the summary).  A final summary table is printed and
persisted to ./benchmarks/_run-summaries/<ts>/summary.{json,txt}.

When a [[endpoints]] section has no [[endpoints.models]], the script queries
the endpoint's ``/v1/models`` and runs benchmarks for **every** model that
the endpoint reports.

Available benchmarks (matches the flake apps and the *.sh / *.py drivers):
    llama-benchy   -> llama-benchy-benchmarks.sh
    aider          -> aider-polyglot-benchmarks.sh
    terminal-bench -> terminal-bench-benchmarks.sh
    tool-eval-bench -> tool-eval-bench-benchmarks.sh
    llmprobe       -> llmprobe_bench.py
    smoke          -> run inline by this script itself (no driver)

"smoke" always runs first, for every model — no need to list it in the TOML
— and it gates that model: if the smoke job fails, the model's remaining
benchmarks are skipped for this run (shown as SKIP in the summary).  To run a
model without the smoke check, narrow with --only, e.g. --only aider.

Usage:
    run_benchmarks.py [--config benchmarks.toml] [--dry-run] [--new]
                      [--only bench[,bench...]] [--endpoint NAME] [--model NAME]

If --config is omitted, the script looks for ./benchmarks.toml next to itself.

Config schema (TOML):

    output_dir = "./benchmarks"   # optional, default "./benchmarks"

    [[endpoints]]
    name       = "local"
    url        = "http://localhost:8080/v1"
    api_key    = "EMPTY"           # optional
    benchmarks = ["llama-benchy", "tool-eval-bench"]  # default for this endpoint

      [[endpoints.models]]
      name       = "qwen2.5-coder-32b"
      alias      = "qwen25-coder-32b-q4"   # optional: friendlier name used for
                                           # output dirs + summary display.  The
                                           # endpoint still receives `name` as
                                           # the model id.
      benchmarks = ["llama-benchy", "aider", "tool-eval-bench"]  # override
      # ("smoke" need not be listed: it is always inserted first for every
      # model and gates the others — on failure they are skipped for it)

      [[endpoints.models]]
      name = "gpt-oss-120b"
      # inherits endpoint-level benchmarks

    # If [[endpoints.models]] is omitted, the script queries the endpoint's
    # /v1/models and benchmarks every model it reports:
    #
    #   [[endpoints]]
    #   name       = "my-endpoint"
    #   url        = "http://localhost:22548/v1"
    #   api_key    = "EMPTY"
    #   benchmarks = ["llama-benchy", "tool-eval-bench"]
    #   edit_format = "diff"     # optional: aider edit format (default: "whole")
    #   # no [[endpoints.models]] — fetches all models from the endpoint
    #
    # An endpoint-level `edit_format` can be overridden per-model:
    #
    #   [[endpoints.models]]
    #   name       = "my-coder-model"
    #   edit_format = "diff"     # override for this model only
    #
    # Reasoning effort (client side, no server change needed): set
    # `reasoning_effort` on the endpoint or the model (model wins).  A string
    # runs one effort; a list runs the model once per effort:
    #
    #   [[endpoints.models]]
    #   name             = "zai-org/GLM-5.3"
    #   alias            = "glm-5.3"
    #   reasoning_effort = ["low", "high", "max"]
    #
    # Each effort gets its own output dir: "<alias or name>-effort-<effort>".
    # Exception: a single string effort on a model with an explicit alias uses
    # the alias verbatim.  The effort is sent as the OpenAI `reasoning_effort`
    # request field (smoke, aider, tool-eval-bench), as
    # llmprobe --reasoning, and as the harbor agent kwarg `reasoning_effort`
    # (terminal-bench).  llama-benchy cannot send it and ignores it.
    #
    # Service bring-up (container launchers)
    # ---------------------------------------
    # Endpoints that are NOT already running (the hand-launched podman
    # launchers on host.thing, e.g. vllm-dockerized-Muse-Glimmer-1.5-30B-NVFP4)
    # declare a `start_command` per model.  Before the model's first job the
    # runner then:
    #   1. probes /v1/models — if the requested model is already served, the
    #      running container is reused,
    #   2. otherwise stops whatever publishes the port (podman/docker
    #      `ps -q --filter publish=<port>` + rm -f, or the model's
    #      stop_command),
    #   3. runs start_command in the background (log:
    #      <output_dir>/<alias>/service.log),
    #   4. polls /v1/models until the model answers or startup_timeout
    #      expires (the launcher may download weights first, so keep the
    #      timeout generous).
    # On failure the model's jobs are skipped with "service bring-up failed".
    # After the model's jobs the service is stopped again (stop_after =
    # "auto": only services this run started) so the next model on the same
    # port can claim it; models sharing a port therefore run sequentially.
    #
    #   [[endpoints]]
    #   name       = "rtx5090-launchers"
    #   url        = "http://localhost:22545/v1"
    #   benchmarks = ["llama-benchy"]
    #
    #     [[endpoints.models]]
    #     name          = "Muse-Glimmer-1.5-30B-NVFP4"   # served model id
    #     alias         = "rtx5090-vllm-Muse-Glimmer-1.5-30B"
    #     start_command = "vllm-dockerized-Muse-Glimmer-1.5-30B-NVFP4"
    #     startup_timeout = 1800      # seconds (default; covers hf downloads)
    #     # port = 22545               # optional; default: derived from url
    #     # ready_ids = ["localhost:22545"]  # optional: service is only
    #     #         # considered correct when its /v1/models list equals this
    #     #         # set exactly (disambiguates launchers that serve the
    #     #         # generic localhost:<port> id, e.g. ninfer)
    #     # stop_command = "podman rm -f <name>"  # optional custom stop
    #     # stop_after = "auto"     # "auto" (stop only what this run started),
    #     #                     # true (always stop), false (leave running)
    #     # [endpoints.models.env] # extra env vars for start_command
    #     # KV_CACHE_DTYPE = "nvfp4_swa_fp8"
    #     # [endpoints.models.metadata]  # free-form; recorded in service.json
    #     # backend = "vllm"
    """

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field, asdict
from datetime import datetime
from pathlib import Path
from typing import Any


# Map of logical benchmark id -> driver script (relative to this file's dir).
# We resolve the driver per call so the script also works when run from the
# nix-built flake (where SCRIPT_DIR contains the wrappers).
# Sentinel value None marks "handled inline" (no subprocess driver).
BENCHMARKS: dict[str, str | None] = {
    "llama-benchy":   "llama-benchy-benchmarks.sh",
    "aider":          "aider-polyglot-benchmarks.sh",
    "terminal-bench": "terminal-bench-benchmarks.sh",
    "tool-eval-bench": "tool-eval-bench-benchmarks.sh",
    "llmprobe":       "llmprobe_bench.py",
    "smoke":          None,  # inline: simple liveness check, writes smoke.ok
}


# Slug helper so output dirs line up across benchmarks' per-model directory
# naming.
_SLUG_RE = re.compile(r"[^a-zA-Z0-9._-]")


def slugify_model(model: str) -> str:
    return _SLUG_RE.sub("-", model.replace("/", "_").replace(":", "-"))


@dataclass
class ServiceSpec:
    """How to bring up (and tear down) the service serving a model.

    Attached to every Job of a [[endpoints.models]] entry that declares a
    `start_command`; None means the endpoint is expected to be up already.
    """

    start_command: str | list[str]  # launcher binary (string via bash -c, or argv)
    port: int  # host port the service publishes (derived from the endpoint url)
    startup_timeout: float = 1800.0  # seconds to wait for /v1/models to answer
    poll_interval: float = 5.0  # seconds between probes while waiting
    stop_command: str | list[str] | None = None  # None: podman/docker rm by published port
    stop_after: Any = "auto"  # "auto" | True | False — which services to stop afterwards
    ready_ids: list[str] | None = None  # exact served-id set that identifies this service
    env: dict[str, str] = field(default_factory=dict)  # extra env for start_command
    metadata: dict[str, Any] = field(default_factory=dict)  # free-form, -> service.json


@dataclass
class Job:
    endpoint_name: str
    endpoint_url: str
    api_key: str
    model: str          # model id sent to the endpoint (the real API name)
    bench: str
    alias: str | None = None  # friendly name used for output dirs + display
    edit_format: str = "whole"  # aider edit format (whole, diff, etc.)
    reasoning_effort: str | None = None  # OpenAI reasoning_effort sent per request
    service: ServiceSpec | None = None  # bring-up spec when the endpoint is not always-on
    # Result fields populated after run():
    returncode: int | None = None
    duration_s: float | None = None
    error: str | None = None

    @property
    def display_name(self) -> str:
        """Name to use for output dirs, summary table, and run-name."""
        return self.alias or self.model


@dataclass
class Plan:
    output_dir: Path
    jobs: list[Job] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Config loading
# ---------------------------------------------------------------------------
def load_config(path: Path) -> dict[str, Any]:
    with path.open("rb") as f:
        return tomllib.load(f)


def fetch_models_from_endpoint(endpoint_url: str, api_key: str) -> list[str]:
    """Fetch the list of model ids from an OpenAI-compatible /models endpoint."""
    url = endpoint_url.rstrip("/").removesuffix("/v1") + "/v1/models"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {api_key}"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.load(r)
        models = [m["id"] for m in data.get("data", [])]
        return models
    except Exception as e:
        print(
            f"!!! Error fetching models from {url}: {e}",
            file=sys.stderr,
        )
        return []


def build_plan(
    cfg: dict[str, Any],
    only_benches: set[str] | None,
    only_endpoint: str | None,
    only_model: str | None,
) -> Plan:
    output_dir = Path(cfg.get("output_dir", "./benchmarks")).resolve()
    endpoints = cfg.get("endpoints", [])
    if not endpoints:
        raise SystemExit("Config error: no [[endpoints]] defined")

    plan = Plan(output_dir=output_dir)

    for ep in endpoints:
        ep_name = ep.get("name") or ep.get("url")
        if not ep_name:
            raise SystemExit(f"Config error: endpoint missing both name and url: {ep!r}")
        if only_endpoint and ep_name != only_endpoint:
            continue

        url = ep.get("url")
        if not url:
            raise SystemExit(f"Config error: endpoint {ep_name!r} missing url")
        api_key = ep.get("api_key", "EMPTY")
        default_benches = ep.get("benchmarks", [])
        models = ep.get("models", [])
        ep_edit_format = ep.get("edit_format", "whole")
        ep_effort = ep.get("reasoning_effort")
        if not models:
            # No [[endpoints.models]] defined — fetch from the endpoint's
            # /v1/models endpoint and run for every model that is configured.
            print(
                f">>> No [[endpoints.models]] for {ep_name!r}; fetching models from endpoint...",
                file=sys.stderr,
            )
            models = fetch_models_from_endpoint(url, api_key)
            if not models:
                raise SystemExit(
                    f"Config error: endpoint {ep_name!r} returned no models (or fetch failed). "
                    f"Either populate [[endpoints.models]] in the TOML or ensure the endpoint is reachable."
                )
            print(
                f"    Found {len(models)} model(s) from {url}",
                file=sys.stderr,
            )

        # Normalize models so each entry is a dict with at least a "name" key.
        # TOML [[endpoints.models]] entries are already dicts; API-fetched models
        # come as plain strings.
        def _normalize_model(m):
            if isinstance(m, str):
                return {"name": m}
            return m

        for mdl in models:
            mdl = _normalize_model(mdl)
            mname = mdl.get("name")
            if not mname:
                raise SystemExit(f"Config error: endpoint {ep_name!r} has model without name")
            malias = mdl.get("alias") or None
            model_edit_format = mdl.get("edit_format", ep_edit_format)
            efforts = _normalize_efforts(
                mdl.get("reasoning_effort", ep_effort), f"{ep_name}/{mname}"
            )
            for effort, effort_alias in _effort_variants(efforts, mname, malias):
                # --model filter matches the real name, the alias or the effort alias
                if only_model and only_model not in (mname, malias, effort_alias):
                    continue
                _append_model_jobs(
                    plan, mdl, default_benches, only_benches, ep_name, url, api_key,
                    mname, effort_alias, model_edit_format, effort,
                )
    return plan


def _normalize_efforts(value: Any, where: str) -> list[str | None]:
    """TOML reasoning_effort (absent, string or list) -> list of efforts."""
    if value is None:
        return [None]
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list) or not value or not all(
        isinstance(v, str) and v.strip() for v in value
    ):
        raise SystemExit(
            f"Config error: reasoning_effort for {where} must be a non-empty string or list of strings"
        )
    return [v.strip() for v in value]


def _effort_variants(
    efforts: list[str | None], mname: str, malias: str | None
) -> list[tuple[str | None, str | None]]:
    """Pair each effort with the alias that names its output dir."""
    if efforts == [None]:
        return [(None, malias)]
    if len(efforts) == 1 and malias:
        # Explicit alias + single effort: the user named the run; keep it.
        return [(efforts[0], malias)]
    base = malias or mname
    return [(e, f"{base}-effort-{e}") for e in efforts]


def _parse_service_spec(mdl: dict[str, Any], url: str, where: str) -> ServiceSpec | None:
    """Build a ServiceSpec from a model entry when it has start_command."""
    if "start_command" not in mdl:
        return None
    sc = mdl["start_command"]
    if not isinstance(sc, (str, list)) or (isinstance(sc, str) and not sc.strip()) or (
        isinstance(sc, list) and (not sc or not all(isinstance(a, str) and a for a in sc))
    ):
        raise SystemExit(
            f"Config error: start_command for {where} must be a non-empty string or a list of strings"
        )
    if "port" in mdl and not isinstance(mdl["port"], int):
        raise SystemExit(f"Config error: port for {where} must be an integer")
    port = mdl.get("port")
    if port is None:
        try:
            port = urllib.parse.urlsplit(url).port
        except ValueError:
            port = None
        if port is None:
            raise SystemExit(
                f"Config error: start_command for {where} needs an explicit port "
                f"(could not derive one from url {url!r})"
            )
    timeout = mdl.get("startup_timeout", 1800)
    if not isinstance(timeout, (int, float)) or timeout <= 0:
        raise SystemExit(
            f"Config error: startup_timeout for {where} must be a positive number of seconds"
        )
    poll = mdl.get("poll_interval", 5.0)
    if not isinstance(poll, (int, float)) or poll <= 0:
        raise SystemExit(
            f"Config error: poll_interval for {where} must be a positive number of seconds"
        )
    stop_cmd = mdl.get("stop_command")
    if stop_cmd is not None and not isinstance(stop_cmd, (str, list)):
        raise SystemExit(
            f"Config error: stop_command for {where} must be a string or list of strings"
        )
    stop_after = mdl.get("stop_after", "auto")
    if stop_after not in ("auto", True, False):
        raise SystemExit(
            f"Config error: stop_after for {where} must be \"auto\", true or false"
        )
    ready_ids = mdl.get("ready_ids")
    if ready_ids is not None and not isinstance(ready_ids, list):
        raise SystemExit(f"Config error: ready_ids for {where} must be a list of strings")
    env = mdl.get("env", {})
    if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()):
        raise SystemExit(f"Config error: env for {where} must be a table of strings")
    metadata = mdl.get("metadata", {})
    if not isinstance(metadata, dict):
        raise SystemExit(f"Config error: metadata for {where} must be a table")
    return ServiceSpec(
        start_command=sc,
        port=port,
        startup_timeout=float(timeout),
        poll_interval=float(poll),
        stop_command=stop_cmd,
        stop_after=stop_after,
        ready_ids=ready_ids,
        env=dict(env),
        metadata=dict(metadata),
    )


def _append_model_jobs(
    plan: Plan,
    mdl: dict[str, Any],
    default_benches: list[str],
    only_benches: set[str] | None,
    ep_name: str,
    url: str,
    api_key: str,
    mname: str,
    malias: str | None,
    model_edit_format: str,
    effort: str | None,
) -> None:
    # "smoke" is implicit: always placed first in the model's list (unless a
    # --only filter drops it); when its run fails, the model's remaining benchmarks
    # are skipped by the execution loop below (otherwise they
    # waste warmup calls on a backend that can't respond).
    benches = ["smoke"] + [b for b in mdl.get("benchmarks", default_benches) if b != "smoke"]
    service_spec = _parse_service_spec(mdl, url, f"{ep_name}/{mname}")
    for b in benches:
        if b not in BENCHMARKS:
            raise SystemExit(
                f"Config error: unknown benchmark {b!r} for {ep_name}/{mname}. "
                f"Valid: {sorted(BENCHMARKS)}"
            )
        if only_benches and b not in only_benches:
            continue
        plan.jobs.append(
            Job(
                endpoint_name=ep_name,
                endpoint_url=url,
                api_key=api_key,
                model=mname,
                alias=malias,
                bench=b,
                edit_format=model_edit_format,
                reasoning_effort=effort,
                service=service_spec,
            )
        )


# ---------------------------------------------------------------------------
# Driver resolution + execution
# ---------------------------------------------------------------------------
# Logical bench id -> flake wrapper name (provides correct runtime deps:
# `uv`/`python3` for llama-benchy and tool-eval-bench, podman/docker for
# aider, etc).
WRAPPERS: dict[str, str] = {
    "llama-benchy":   "llama-benchy-bench",
    "aider":          "aider-bench",
    "terminal-bench": "terminal-bench",
    "tool-eval-bench": "tool-eval-bench-bench",
    "llmprobe":       "llmprobe-bench",
    # "smoke" is intentionally absent — handled inline by run_smoke_job().
}

# Drivers that have no way to send reasoning_effort.
EFFORT_UNSUPPORTED = {"llama-benchy"}


# ---------------------------------------------------------------------------
# Service bring-up (container launchers with start_command)
# ---------------------------------------------------------------------------
@dataclass
class ServiceState:
    ok: bool
    started: bool  # True when this run launched the service (reused otherwise)
    done: bool  # teardown already ran (last job of the model done)


def ensure_service_up(job: Job, plan: Plan, states: dict[str, ServiceState]) -> bool:
    """Bring the service up once per (endpoint, model); teardown afterwards.

    The first job of a model triggers bring_up_service(); every later job
    reuses that result. After the model's last job, stop_after decides:
    "auto" stops only services this run started (freeing the shared port for
    the next launcher), true always stops, false leaves it running.
    """
    spec = job.service
    assert spec is not None
    # Keyed by display name too: two entries may benchmark the same served
    # model id with different launch configs (e.g. Muse-Glimmer with KV cache
    # auto vs nvfp4_swa_fp8) — those must not share service state.
    key = f"{job.endpoint_url}::{job.display_name}"
    state = states.get(key)
    if state is None:
        ok, started = bring_up_service(job, plan.output_dir)
        state = ServiceState(ok=ok, started=started, done=False)
        states[key] = state
    if state.ok and not state.done and _is_last_job_of_service(job, plan):
        state.done = True
        if spec.stop_after is True or (spec.stop_after == "auto" and state.started):
            reason = "benchmarks done" if state.started else "stop_after=true"
            stop_service(spec, reason)
    return state.ok


def _is_last_job_of_service(job: Job, plan: Plan) -> bool:
    """True when no later job in execution order still needs this service."""
    key = f"{job.endpoint_url}::{job.display_name}"
    for later in plan.jobs[plan.jobs.index(job) + 1 :]:
        if f"{later.endpoint_url}::{later.display_name}" == key:
            return False
    return True


def probe_models(endpoint_url: str, api_key: str, timeout: float = 10.0) -> list[str] | None:
    """Quietly return served model ids, or None when the endpoint does not answer."""
    url = endpoint_url.rstrip("/").removesuffix("/v1") + "/v1/models"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {api_key}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.load(r)
        return [m["id"] for m in data.get("data", [])]
    except Exception:  # noqa: BLE001
        return None


def service_ready(ids: list[str], job_model: str, spec: ServiceSpec) -> bool:
    """Whether /v1/models proves the *right* service is up.

    With ready_ids, the served set must equal it exactly — a different
    launcher publishing the same port (e.g. ninfer's generic
    localhost:<port> id) does not count as up for this model.
    Otherwise it suffices that the requested model id is served.
    """
    if ids is None:
        return False
    if spec.ready_ids is not None:
        return set(ids) == set(spec.ready_ids)
    return job_model in ids


def _fmt_cmd(cmd: str | list[str]) -> str:
    return cmd if isinstance(cmd, str) else repr(cmd)


def _exec_env(spec: ServiceSpec) -> dict[str, str]:
    env = os.environ.copy()
    env.update(spec.env)
    return env


def stop_port_publishers(port: int) -> str | None:
    """podman rm -f whatever publishes `port`; None when the port is free.

    Tries podman first, falls back to docker when podman is absent.
    """
    for engine in ("podman", "docker"):
        exe = shutil.which(engine)
        if not exe:
            continue
        try:
            ps = subprocess.run(
                [exe, "ps", "-q", "--filter", f"publish={port}"],
                capture_output=True, text=True, timeout=30,
            )
        except Exception as e:  # noqa: BLE001
            print(f"    warn: {engine} ps failed: {e}", file=sys.stderr)
            continue
        ids = [l for l in ps.stdout.splitlines() if l.strip()]
        if not ids:
            return None
        for cid in ids:
            subprocess.run([exe, "rm", "-f", cid], timeout=60, check=False)
        return f"{engine} rm -f " + " ".join(ids)
    return None


def stop_service(spec: ServiceSpec, reason: str) -> None:
    """Tear the service down (stop_command, else rm by published port)."""
    if spec.stop_command is not None:
        cmd = spec.stop_command
        argv = ["bash", "-c", cmd] if isinstance(cmd, str) else list(cmd)
        print(f"    stopping service ({reason}): {_fmt_cmd(cmd)}")
        subprocess.run(argv, check=False, timeout=120, env=_exec_env(spec))
    else:
        print(f"    stopping service ({reason}): removing containers publishing :{spec.port}")
        stop_port_publishers(spec.port)


def bring_up_service(job: Job, output_dir: Path) -> tuple[bool, bool]:
    """Ensure the service for `job` is up. Returns (ok, started_by_this_run).

    Idempotent: when /v1/models already proves the right service answers,
    the running container is reused (started=False). Writes
    <model_dir>/service.json with the outcome and the spec's metadata.
    """
    spec = job.service
    assert spec is not None
    model_dir = output_dir / slugify_model(job.display_name)
    model_dir.mkdir(parents=True, exist_ok=True)
    log_path = model_dir / "service.log"
    info_path = model_dir / "service.json"

    record: dict[str, Any] = {
        "timestamp": datetime.now().isoformat(timespec="seconds"),
        "endpoint": job.endpoint_url,
        "model": job.model,
        "start_command": spec.start_command if isinstance(spec.start_command, str) else " ".join(spec.start_command),
        "port": spec.port,
        **{"metadata:" + k: v for k, v in spec.metadata.items()},
    }

    def _write_info(extra: dict[str, Any]) -> None:
        record.update(extra)
        info_path.write_text(json.dumps(record, indent=2) + "\n")

    # 1. already up (right service) -> reuse.
    ids = probe_models(job.endpoint_url, job.api_key)
    if service_ready(ids, job.model, spec):
        print(f"    service already up on :{spec.port} — reusing it")
        _write_info({"outcome": "reused", "served_ids": ids})
        return True, False

    # 2. free the port (a different launcher may own it).
    if ids:
        stopped = stop_port_publishers(spec.port) if spec.stop_command is None else "stop_command"
        if stopped:
            print(f"    port {spec.port} serves other model(s) {ids}; stopping them: {stopped}")
        elif spec.stop_command is not None:
            stop_service(spec, "different service on port")
    else:
        # Nothing answers, but a dead container could still hold the port.
        stop_port_publishers(spec.port)

    # 3. launch in the background, log to service.log.
    argv = ["bash", "-c", spec.start_command] if isinstance(spec.start_command, str) else list(spec.start_command)
    print(f"    starting service: {_fmt_cmd(spec.start_command)}  (log: {log_path})")
    log = log_path.open("ab")
    try:
        proc = subprocess.Popen(argv, stdout=log, stderr=log, start_new_session=True, env=_exec_env(spec))
    except FileNotFoundError as e:
        _write_info({"outcome": "failed", "error": f"start_command not found: {e}"})
        print(f"    !!! service start failed: {e}", file=sys.stderr)
        return False, False

    # 4. poll /v1/models until the requested model answers or timeout.
    start = time.monotonic()
    deadline = start + spec.startup_timeout
    _write_info({"outcome": "starting", "pid": proc.pid})
    while time.monotonic() < deadline:
        time.sleep(spec.poll_interval)
        rc = proc.poll()
        if rc is not None:
            _write_info({"outcome": "failed", "error": f"start_command exited with rc={rc}", "returncode": rc})
            print(f"    !!! service bring-up failed: start_command exited with rc={rc} (see {log_path})", file=sys.stderr)
            return False, False
        ids = probe_models(job.endpoint_url, job.api_key)
        if service_ready(ids, job.model, spec):
            waited = time.monotonic() - start
            _write_info({"outcome": "started", "pid": proc.pid, "served_ids": ids, "startup_s": round(waited, 1)})
            print(f"    service up after {waited:.0f}s — served ids: {ids}")
            return True, True
    _write_info({"outcome": "failed", "error": f"timeout after {spec.startup_timeout:.0f}s waiting for {job.model!r} on {job.endpoint_url}"})
    print(
        f"    !!! service bring-up failed: {job.model!r} not served after "
        f"{spec.startup_timeout:.0f}s (see {log_path})",
        file=sys.stderr,
    )
    return False, False



# ---------------------------------------------------------------------------
# Smoke test (inline, no subprocess driver)
# ---------------------------------------------------------------------------
def run_smoke_job(job: Job, output_dir: Path, force_new: bool) -> None:
    """Issue a single tiny chat-completion request and assert a non-empty reply.

    On success, writes ``<output_dir>/<slug>/smoke.ok`` (which also acts as the
    skip marker for subsequent runs unless ``--new`` is passed).  On failure,
    writes ``smoke.fail`` containing the error so the cause is visible without
    digging through logs.
    """
    slug = slugify_model(job.display_name)
    model_dir = output_dir / slug
    model_dir.mkdir(parents=True, exist_ok=True)
    ok_path = model_dir / "smoke.ok"
    fail_path = model_dir / "smoke.fail"

    if not force_new and ok_path.exists():
        print(f"    SKIP smoke: {ok_path} already exists (use --new to re-run)")
        job.returncode = 0
        job.duration_s = 0.0
        return

    # Best-effort: clear any stale failure marker from a previous attempt.
    if fail_path.exists():
        try:
            fail_path.unlink()
        except OSError:
            pass

    url = job.endpoint_url.rstrip("/") + "/chat/completions"
    body: dict[str, Any] = {
        "model": job.model,
        "messages": [
            {"role": "user", "content": "Say 'pong' and nothing else."},
        ],
        "max_tokens": 16,
        "temperature": 0.0,
        "stream": False,
    }
    # Send the effort so an endpoint that rejects it fails here, before the
    # long benchmarks start.
    if job.reasoning_effort:
        body["reasoning_effort"] = job.reasoning_effort
    payload = json.dumps(body).encode()
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {job.api_key}",
        },
    )

    start = datetime.now()
    err: str | None = None
    reply: str | None = None
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read()
        data = json.loads(body)
        choices = data.get("choices") or []
        if not choices:
            err = f"no choices in response: {body[:200]!r}"
        else:
            msg = choices[0].get("message") or {}
            content = msg.get("content")
            if isinstance(content, list):
                parts = [
                    p.get("text", "") for p in content
                    if isinstance(p, dict) and p.get("type") == "text"
                ]
                reply = "".join(parts).strip()
            elif isinstance(content, str):
                reply = content.strip()
            elif content is None:
                reply = ""
            else:
                reply = str(content).strip()
            if not reply:
                finish = choices[0].get("finish_reason") or "unknown"
                reply = f"(empty content, finish_reason={finish})"
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            detail = ""
        err = f"HTTP {e.code}: {e.reason}{(' — ' + detail) if detail else ''}"
    except Exception as e:  # noqa: BLE001
        err = f"{type(e).__name__}: {e}"

    job.duration_s = (datetime.now() - start).total_seconds()

    if err:
        job.returncode = 1
        job.error = err
        fail_path.write_text(
            json.dumps({
                "timestamp": datetime.now().isoformat(timespec="seconds"),
                "endpoint": job.endpoint_url,
                "model": job.model,
                "error": err,
                "duration_s": job.duration_s,
            }, indent=2) + "\n",
        )
        print(f"    !!! smoke FAIL: {err}", file=sys.stderr)
        return

    job.returncode = 0
    ok_path.write_text(
        json.dumps({
            "timestamp": datetime.now().isoformat(timespec="seconds"),
            "endpoint": job.endpoint_url,
            "model": job.model,
            "reply": reply,
            "duration_s": job.duration_s,
        }, indent=2) + "\n",
    )
    print(f"    OK smoke: reply={reply!r} ({job.duration_s:.2f}s) -> {ok_path}")


def resolve_driver(bench: str, script_dir: Path) -> list[str]:
    """Return the argv prefix that invokes the driver for `bench`.

    Prefers the flake-installed wrapper on PATH (`aider-bench`,
    `llama-benchy-bench`, `terminal-bench`, `tool-eval-bench-bench`) because
    those wrappers carry the correct runtime dependencies (uv, python,
    podman/docker, LD_LIBRARY_PATH).  Falls back to the raw
    scripts in `script_dir` only when no wrapper is on PATH, e.g. when running
    directly out of a git checkout inside the devShell.
    """
    wrapper = WRAPPERS[bench]
    on_path = shutil.which(wrapper)
    if on_path:
        return [on_path]

    rel = BENCHMARKS[bench]
    local = script_dir / rel
    if local.exists():
        if rel.endswith(".py"):
            return [sys.executable, str(local)]
        return ["bash", str(local)]

    # Last resort: hope the wrapper is on PATH at exec time (will produce a
    # clear FileNotFoundError if not).
    return [wrapper]


def run_job(job: Job, output_dir: Path, script_dir: Path, dry_run: bool, force_new: bool = False, skipped: bool = False) -> None:
    # Inline benches: skip the subprocess-driver path entirely.
    if job.bench == "smoke":
        label = f"{job.alias} ({job.model})" if job.alias else job.model
        print(f"\n>>> [{job.endpoint_name}] {label} :: smoke")
        print(f"    POST {job.endpoint_url.rstrip('/')}/chat/completions  model={job.model}")
        if dry_run:
            job.returncode = 0
            job.duration_s = 0.0
            return
        try:
            run_smoke_job(job, output_dir, force_new=force_new)
        except KeyboardInterrupt:
            job.returncode = 130
            job.error = "interrupted"
            raise
        return

    driver = resolve_driver(job.bench, script_dir)
    argv = driver + [
        "--endpoint", job.endpoint_url,
        "--api-key", job.api_key,
        "--model", job.model,
        "--output-dir", str(output_dir),
    ]
    # When an alias is configured, drive the per-model output directory name
    # off the alias instead of the (often ugly) real model id.  All four
    # driver scripts accept --run-name and use it as the dir suffix.
    if job.alias:
        argv.extend(["--run-name", job.alias])
    if force_new:
        argv.append("--new")
    if job.bench == "aider" and job.edit_format != "whole":
        argv.extend(["--edit-format", job.edit_format])
    if job.reasoning_effort:
        if job.bench in EFFORT_UNSUPPORTED:
            print(f"    note: {job.bench} cannot send reasoning_effort; running without it")
        else:
            argv.extend(["--reasoning-effort", job.reasoning_effort])
    pretty = " ".join(argv)
    label = f"{job.alias} ({job.model})" if job.alias else job.model
    print(f"\n>>> [{job.endpoint_name}] {label} :: {job.bench}")
    print(f"    cmd: {pretty}")

    if dry_run:
        job.returncode = 0
        job.duration_s = 0.0
        return

    if skipped:
        # The caller already set job.returncode=None / job.error; just don't execute.
        return

    start = datetime.now()
    try:
        proc = subprocess.run(argv, check=False)
        job.returncode = proc.returncode
    except FileNotFoundError as e:
        job.returncode = 127
        job.error = f"driver not found: {e}"
        print(f"    !!! {job.error}", file=sys.stderr)
    except KeyboardInterrupt:
        job.returncode = 130
        job.error = "interrupted"
        raise
    except Exception as e:  # noqa: BLE001
        job.returncode = 1
        job.error = f"{type(e).__name__}: {e}"
        print(f"    !!! {job.error}", file=sys.stderr)
    finally:
        job.duration_s = (datetime.now() - start).total_seconds()


# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
def write_summary(plan: Plan, ts: str) -> Path:
    board_dir = plan.output_dir / "_run-summaries" / ts
    board_dir.mkdir(parents=True, exist_ok=True)

    json_path = board_dir / "summary.json"
    txt_path = board_dir / "summary.txt"

    payload = {
        "timestamp": ts,
        "output_dir": str(plan.output_dir),
        "jobs": [asdict(j) for j in plan.jobs],
    }
    json_path.write_text(json.dumps(payload, indent=2) + "\n")

    lines: list[str] = []
    lines.append("=" * 90)
    lines.append(f"RUN SUMMARY  ({ts})")
    lines.append("=" * 90)
    lines.append(
        f"{'Endpoint':<20} | {'Model':<35} | {'Benchmark':<14} | {'rc':<3} | {'dur(s)':<8} | status"
    )
    lines.append("-" * 90)
    ok = 0
    fail = 0
    skip = 0
    for j in plan.jobs:
        if j.returncode is None:
            status = f"SKIP ({j.error or 'not run'})"
            skip += 1
        elif j.returncode == 0:
            status = "OK"
            ok += 1
        else:
            status = f"FAIL ({j.error or 'rc!=0'})"
            fail += 1
        dur = f"{j.duration_s:.1f}" if j.duration_s is not None else "-"

        rc = "-" if j.returncode is None else str(j.returncode)
        lines.append(
            f"{j.endpoint_name:<20.20} | {j.display_name:<35.35} | {j.bench:<14} | {rc:<3} | {dur:<8} | {status}"
        )
    lines.append("-" * 90)
    total = f"Total: {len(plan.jobs)}   OK: {ok}   FAIL: {fail}"
    if skip:
        total += f"   SKIP: {skip}"
    lines.append(total)
    text = "\n".join(lines) + "\n"
    txt_path.write_text(text)
    print("\n" + text)
    print(f">>> Summary dir: {board_dir}")
    return board_dir


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Single entrypoint that runs configured benchmarks across endpoints/models.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    p.add_argument(
        "-c", "--config",
        default=None,
        help="Path to TOML config (default: ./benchmarks.toml next to this script or CWD)",
    )
    p.add_argument(
        "--only",
        default=None,
        help="Comma-separated subset of benchmarks to run (e.g. 'llama-benchy,tool-eval-bench'); "
             "'smoke' is in the plan only when explicitly listed here.",
    )
    p.add_argument("--endpoint", default=None, help="Run jobs only for this endpoint name")
    p.add_argument("--model", default=None, help="Run jobs only for this model name")
    p.add_argument("--dry-run", action="store_true", help="Print the plan; don't execute")
    p.add_argument(
        "--new",
        action="store_true",
        help="Re-run benchmarks even if an output symlink already exists (default: skip if symlink present)",
    )
    p.add_argument(
        "--edit-format",
        default="whole",
        help="Edit format for aider benchmark (default: whole). When not 'whole', the format is appended to the output file name.",
    )
    p.add_argument(
        "--list-benchmarks", action="store_true", help="Print supported benchmark ids and exit"
    )
    return p.parse_args()


def find_default_config(script_dir: Path) -> Path | None:
    for candidate in (Path.cwd() / "benchmarks.toml", script_dir.parent / "benchmarks.toml"):
        if candidate.is_file():
            return candidate
    return None


def main() -> int:
    args = parse_args()
    if args.list_benchmarks:
        for k, v in BENCHMARKS.items():
            print(f"{k:<15}  ->  {v}")
        return 0

    script_dir = Path(__file__).resolve().parent
    cfg_path = Path(args.config).resolve() if args.config else find_default_config(script_dir)
    if not cfg_path or not cfg_path.is_file():
        print(
            "Error: no config file found.  Pass --config <path> or create benchmarks.toml.",
            file=sys.stderr,
        )
        return 2

    print(f">>> config: {cfg_path}")
    cfg = load_config(cfg_path)

    only_benches = (
        {b.strip() for b in args.only.split(",") if b.strip()} if args.only else None
    )
    if only_benches:
        unknown = only_benches - set(BENCHMARKS)
        if unknown:
            print(f"Error: --only contains unknown benchmarks: {sorted(unknown)}", file=sys.stderr)
            return 2

    plan = build_plan(cfg, only_benches, args.endpoint, args.model)
    if not plan.jobs:
        print("No jobs to run (after filters).", file=sys.stderr)
        return 1

    plan.output_dir.mkdir(parents=True, exist_ok=True)

    print(f">>> output dir: {plan.output_dir}")
    print(f">>> planned jobs: {len(plan.jobs)}")
    for j in plan.jobs:
        label = f"{j.alias} ({j.model})" if j.alias else j.model
        effort = f" [reasoning_effort={j.reasoning_effort}]" if j.reasoning_effort else ""
        print(f"    - [{j.endpoint_name}] {label} :: {j.bench}{effort}")

    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    # CLI --edit-format overrides the TOML default for all aider jobs.
    if args.edit_format != "whole":
        for job in plan.jobs:
            if job.bench == "aider":
                job.edit_format = args.edit_format

    service_states: dict[str, ServiceState] = {}
    try:
        for i, job in enumerate(plan.jobs):
            # Smoke gate: skip a model's remaining benchmarks as soon as its
            # smoke job fails — the backend can't even do a liveness check,
            # so warmup-heavy benchmarks would only waste a roundtrip.
            gated = False
            if job.bench != "smoke":
                smoke_job = next((j for j in reversed(plan.jobs[:i]) if j.bench == "smoke"), None)
                gated = smoke_job is not None and smoke_job.returncode not in (None, 0)
            if gated:
                job.returncode = None
                job.duration_s = None
                job.error = "skipped: smoke failed"
                label = f"{job.alias} ({job.model})" if job.alias else job.model
                print(f"\n>>> [{job.endpoint_name}] {label} :: {job.bench}")
                print(f"    SKIP: not run — smoke failed for this model")
                continue
            if job.service is not None and not args.dry_run:
                if not ensure_service_up(job, plan, service_states):
                    job.returncode = None
                    job.duration_s = None
                    job.error = "skipped: service bring-up failed"
                    label = f"{job.alias} ({job.model})" if job.alias else job.model
                    print(f"\n>>> [{job.endpoint_name}] {label} :: {job.bench}")
                    print(f"    SKIP: not run — service bring-up failed")
                    continue
            run_job(job, plan.output_dir, script_dir, args.dry_run, force_new=args.new, skipped=gated)
    except KeyboardInterrupt:
        print("\n!!! interrupted; writing partial summary", file=sys.stderr)

    write_summary(plan, ts)

    any_fail = any(j.returncode not in (0, None) for j in plan.jobs)
    return 1 if any_fail else 0


if __name__ == "__main__":
    sys.exit(main())
