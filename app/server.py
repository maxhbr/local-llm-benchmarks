#!/usr/bin/env python3
"""Dashboard dev server: regenerate derived files on change, serve with live reload.

Replacement for `just serve` (scripts/benchmarks.update.sh) and for the
retired scripts/benchmarks.watch.sh.  It

  * runs scripts/benchmarks.update.sh --no-serve once at startup and again
    whenever a non-generated file under benchmarks/ changes,
  * serves the dashboard with app/ taking precedence over benchmarks/, so
    frontend assets and data files resolve on a single origin,
  * pushes a "reload" event over Server-Sent Events to every connected
    browser tab whenever derived files were regenerated, and injects the
    listening snippet into every served HTML document.

Usage:
  app/server.py                          # benchmarks/ + app/, port 8000
  app/server.py --port 8080              # custom port (or $HTTP_PORT)
  app/server.py path/to/bench            # custom data dir (positional)
  app/server.py --app-dir DIR            # custom frontend dir
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import os
import sys
from pathlib import Path

from aiohttp import web
from watchfiles import awatch, Change

# Files that benchmarks.update.sh writes.  They are excluded from the watch
# stream so a regeneration cannot re-trigger itself in a loop.  This covers
# everything update.sh produces (steps 1-6).
GENERATED_NAMES = frozenset({
    "datasets.json",
    "llama-benchy.csv",
    "find-fastest.md",
    "aider-pertest.json",
    "aider-pertest.csv",
    "manifest.json",  # only the ones inside _*-scoreboards/, see below
    "manifest.json.gz",  # llmprobe: written gzipped, same location rule
})
GENERATED_DIRS = frozenset({
    "_tool-eval-scoreboards",
    "_llmprobe-scoreboards",
})
GENERATED_SUFFIXES = (".computed", ".yaml")

UPDATE_TIMEOUT = 10 * 60  # seconds; regeneration scans the whole tree

RELOAD_SNIPPET = (
    '<script>(function(){'
    'var s=new EventSource("/_events");'
    's.addEventListener("update",function(){location.reload()});'
    '})();</script>'
)


def is_generated(rel: Path) -> bool:
    """True for paths the update script writes (relative to a watch root)."""
    parts = rel.parts
    if not parts:
        return True
    if rel.name in GENERATED_NAMES and (len(parts) == 1 or parts[0] in GENERATED_DIRS):
        return True
    return tuple(rel.suffixes[-len(GENERATED_SUFFIXES):]) == GENERATED_SUFFIXES


def find_repo_root() -> Path:
    """Locate the repo root by walking up from CWD and from this file."""
    for start in (Path.cwd(), Path(__file__).resolve().parent):
        for candidate in (start, *start.parents):
            if (candidate / "scripts" / "benchmarks.update.sh").is_file():
                return candidate
    sys.exit("error: could not find the repo root (scripts/benchmarks.update.sh); "
             "run from inside the repository")


def resolve_app_dir(explicit: str | None, root: Path) -> Path:
    """Prefer --app-dir, then the working-tree app/ (live edits), then the
    copy next to this script (the nix store copy when run via nix run)."""
    if explicit:
        path = Path(explicit).resolve()
        if not path.is_dir():
            sys.exit(f"error: --app-dir not found: {path}")
        return path
    working = root / "app"
    if working.is_dir():
        return working
    return Path(__file__).resolve().parent


def resolve_under(path: Path, root: Path) -> Path | None:
    """Resolve inside a root without escaping it (no traversal)."""
    try:
        resolved = path.resolve()
        resolved.relative_to(root.resolve())
    except (ValueError, OSError):
        return None
    return resolved


class Regenerator:
    """Runs the update script; coalesces change bursts into single runs."""

    def __init__(self, root: Path, bench_dir: Path, clients: set[asyncio.Queue]):
        self.root = root
        self.bench_dir = bench_dir
        self.clients = clients
        self.dirty = False
        self.running = False

    async def trigger(self) -> None:
        self.dirty = True
        if not self.running:
            await self.run_pending()

    async def run_pending(self) -> None:
        self.running = True
        try:
            # Prepare at least once: the startup call has nothing queued yet, and
            # a pass that arrives during a run re-arms the loop below.
            self.dirty = True
            while self.dirty:
                self.dirty = False
                await self.prepare()
                await self.notify()
        finally:
            self.running = False

    async def prepare(self) -> None:
        script = self.root / "scripts" / "benchmarks.update.sh"
        print(f"==> {script} --no-serve {self.bench_dir}", flush=True)
        env = dict(os.environ, PYTHON=sys.executable)
        try:
            proc = await asyncio.create_subprocess_exec(
                "bash", str(script), "--no-serve", str(self.bench_dir),
                cwd=self.root, env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        except OSError as error:
            print(f"!! cannot run update script: {error}", file=sys.stderr, flush=True)
            return
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), UPDATE_TIMEOUT)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
            print(f"!! update script timed out after {UPDATE_TIMEOUT}s; "
                  "keeping previous outputs", file=sys.stderr, flush=True)
            return
        if out:
            print(out.decode(errors="replace"), end="", flush=True)
        if proc.returncode != 0:
            print(f"!! update script failed with exit code {proc.returncode}; "
                  "keeping previous outputs", file=sys.stderr, flush=True)

    async def notify(self) -> None:
        stamp = dt.datetime.now().isoformat(timespec="seconds")
        for queue in tuple(self.clients):
            try:
                queue.put_nowait(stamp)
            except asyncio.QueueFull:
                self.clients.discard(queue)


def watch_filter(bench: Path, app: Path):
    """Accept source changes only; drop generated files and dotfiles."""
    roots = tuple(r.resolve() for r in (bench, app) if r.is_dir())

    def accept(change: Change, path: str) -> bool:
        candidate = Path(path)
        for root in roots:
            try:
                rel = candidate.relative_to(root)
            except ValueError:
                continue
            if any(part.startswith(".") for part in rel.parts):
                return False
            return not is_generated(rel)
        return False

    return accept


async def watch_sources(regen: Regenerator, bench: Path, app: Path,
                        stop: asyncio.Event) -> None:
    roots = [r for r in (bench, app) if r.is_dir()]
    if not roots:
        return
    async for _changes in awatch(*roots, watch_filter=watch_filter(bench, app),
                                  stop_event=stop):
        await regen.trigger()


def html_with_reload(path: Path) -> web.Response:
    text = path.read_text(encoding="utf-8")
    lowered = text.lower()
    head = lowered.find("<head")
    if head >= 0:
        close = lowered.find(">", head)
    else:
        close = -1
    if close >= 0:
        text = text[:close + 1] + RELOAD_SNIPPET + text[close + 1:]
    else:
        text = RELOAD_SNIPPET + text
    return web.Response(text=text, content_type="text/html", charset="utf-8")


def make_static(bench: Path, app: Path):
    def handler(request: web.Request) -> web.StreamResponse:
        name = request.match_info["tail"]
        if name == "":
            name = "index.html"
        for root in (app, bench):
            target = resolve_under(root / name, root)
            if target is not None and target.is_file():
                if target.suffix == ".html":
                    return html_with_reload(target)
                return web.FileResponse(target)
        raise web.HTTPNotFound(text=f"not found: {name}")

    return handler


async def sse_events(request: web.Request) -> web.StreamResponse:
    response = web.StreamResponse(
        headers={"Content-Type": "text/event-stream", "Cache-Control": "no-cache",
                 "X-Accel-Buffering": "no"})
    await response.prepare(request)
    queue: asyncio.Queue = asyncio.Queue(maxsize=8)
    request.app["clients"].add(queue)
    try:
        await response.write(b"retry: 3000\n\n")
        while True:
            try:
                stamp = await asyncio.wait_for(queue.get(), timeout=15)
            except asyncio.TimeoutError:
                await response.write(b": ping\n\n")
                continue
            await response.write(f"event: update\ndata: {stamp}\n\n".encode())
    except ConnectionResetError:
        pass
    finally:
        request.app["clients"].discard(queue)
    return response


async def start_server(app: web.Application, host: str, port: int) -> None:
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, host, port)
    try:
        await site.start()
    except OSError as error:
        sys.exit(f"error: cannot bind {host}:{port}: {error}")
    shown = host if host else "localhost"
    print(f"serving http://{shown}:{port}/  (Ctrl-C to stop)", flush=True)


def resolve_bench_dir(argument: str | None, root: Path) -> Path:
    """The data directory: the positional argument, else <root>/benchmarks."""
    return Path(argument).resolve() if argument else root / "benchmarks"


async def amain(args: argparse.Namespace) -> None:
    root = find_repo_root()
    bench = resolve_bench_dir(args.benchmarks_dir, root)
    if not bench.is_dir():
        sys.exit(f"error: benchmarks directory not found: {bench}")
    app_dir = resolve_app_dir(args.app_dir, root)

    clients: set[asyncio.Queue] = set()
    regen = Regenerator(root, bench, clients)

    webapp = web.Application()
    webapp["clients"] = clients
    webapp.router.add_get("/_events", sse_events)
    webapp.router.add_get("/{tail:.*}", make_static(bench, app_dir))

    stop = asyncio.Event()

    print(f"app dir:     {app_dir}")
    print(f"benchmarks:  {bench}", flush=True)
    await regen.run_pending()      # fresh derived files before the first load

    watcher = asyncio.create_task(watch_sources(regen, bench, app_dir, stop))
    await start_server(webapp, args.host, args.port)

    try:
        await watcher
    finally:
        stop.set()
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
        await webapp.shutdown()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("benchmarks_dir", nargs="?",
                        help="data directory (default: <root>/benchmarks); "
                             "kept as a positional argument so "
                             '`just serve <dir>` keeps working')
    parser.add_argument("--host", default=os.environ.get("SERVE_HOST", "127.0.0.1"),
                        help="bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("HTTP_PORT", "8000")),
                        help="port (default: $HTTP_PORT or 8000)")
    parser.add_argument("--app-dir", help="frontend directory (default: <root>/app)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        print("\nstopping", flush=True)


if __name__ == "__main__":
    main()
