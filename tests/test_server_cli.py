"""Tests for the dashboard server's command line and path resolution.

The server is normally started through `nix run .#serve`, which carries
aiohttp and watchfiles.  These tests stub those two modules so the argument
handling and directory resolution stay testable with a bare python3.

The bare invocation (`just serve` with no arguments) regressed once: the
argparse namespace had no attribute the default path touched, and only the
no-argument branch evaluated it.  Every test here calls that branch.
"""

import importlib
import importlib.util
import inspect
import re
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

SERVER_SOURCE = Path(__file__).resolve().parent.parent / "app" / "server.py"


def load_server():
    """Import app/server.py, stubbing aiohttp/watchfiles when they are absent."""
    for name in ("aiohttp", "watchfiles"):
        try:
            importlib.import_module(name)
        except ModuleNotFoundError:
            stub = types.ModuleType(name)
            # Only the names server.py binds at import time are needed; the
            # tests never start a server or a watcher.
            stub.web = types.SimpleNamespace()
            stub.awatch = object()
            stub.Change = object()
            sys.modules[name] = stub
    spec = importlib.util.spec_from_file_location("bench_server", SERVER_SOURCE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


server = load_server()


class ParseArgsTests(unittest.TestCase):
    def test_bare_invocation_has_every_attribute_the_default_path_uses(self):
        args = server.parse_args([])
        self.assertIsNone(args.benchmarks_dir)
        self.assertEqual(args.port, 8000)
        self.assertEqual(args.host, "127.0.0.1")
        self.assertIsNone(args.app_dir)

    def test_every_attribute_read_from_the_namespace_is_one_the_parser_defines(self):
        # Guards the bug that broke a bare `just serve`: amain() read
        # args.bench_dir, which the parser never defines, and only the
        # no-argument branch reached that line.
        defined = set(vars(server.parse_args([])))
        read = set()
        for function in (server.amain, server.main):
            read |= set(re.findall(r"\bargs\.(\w+)", inspect.getsource(function)))
        self.assertTrue(read, "expected amain/main to read from the namespace")
        self.assertEqual(read - defined, set(),
                         "amain/main read attributes the parser does not define")

    def test_positional_dir_is_kept_for_just_serve_dir(self):
        args = server.parse_args(["path/to/bench"])
        self.assertEqual(args.benchmarks_dir, "path/to/bench")

    def test_env_and_flags(self):
        with mock.patch.dict("os.environ", {"HTTP_PORT": "8080", "SERVE_HOST": "0.0.0.0"}):
            args = server.parse_args([])
        self.assertEqual(args.port, 8080)
        self.assertEqual(args.host, "0.0.0.0")
        self.assertEqual(server.parse_args(["--port", "9001"]).port, 9001)


class ResolveBenchDirTests(unittest.TestCase):
    def test_default_is_the_repository_data_directory(self):
        root = Path("/repo")
        self.assertEqual(server.resolve_bench_dir(None, root), root / "benchmarks")

    def test_positional_argument_wins_and_is_absolute(self):
        resolved = server.resolve_bench_dir("relative/bench", Path("/repo"))
        self.assertTrue(resolved.is_absolute())
        self.assertEqual(resolved.name, "bench")


class GeneratedFileTests(unittest.TestCase):
    """The watch filter must ignore everything the update script writes."""

    def test_generated_outputs_are_recognised(self):
        generated = [
            "datasets.json",
            "llama-benchy.csv",
            "find-fastest.md",
            "aider-pertest.json",
            "aider-pertest.csv",
            "_agent-bench-scoreboards/manifest.json",
            "_tool-eval-scoreboards/manifest.json",
            "_llmprobe-scoreboards/manifest.json",
            "GLM-5.2/aider.computed.yaml",
            "GLM-5.2/aider-diff.computed.yaml",
        ]
        for path in generated:
            with self.subTest(path=path):
                self.assertTrue(server.is_generated(Path(path)))

    def test_source_files_are_watched(self):
        for path in ["GLM-5.2/llama-benchy.md", "GLM-5.2/smoke.ok",
                     "_agent-bench-scoreboards/20260602-114443/meta.json"]:
            with self.subTest(path=path):
                self.assertFalse(server.is_generated(Path(path)))


class WatchFilterTests(unittest.TestCase):
    def test_dotfiles_and_generated_files_are_rejected(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            bench = Path(tmp) / "benchmarks"
            (bench / "GLM-5.2").mkdir(parents=True)
            (bench / "_llmprobe-scoreboards").mkdir()
            app = Path(tmp) / "app"
            app.mkdir()
            accept = server.watch_filter(bench, app)
            watch = types.SimpleNamespace()
            self.assertFalse(accept(watch, str(bench / "_llmprobe-scoreboards" /
                                              ".manifest.json.x.tmp")))
            self.assertFalse(accept(watch, str(bench / "datasets.json")))
            self.assertFalse(accept(watch, str(bench / "GLM-5.2/aider.computed.yaml")))
            self.assertTrue(accept(watch, str(bench / "GLM-5.2/llama-benchy.md")))
            self.assertTrue(accept(watch, str(app / "js/core.js")))
            # Outside the watched roots.
            self.assertFalse(accept(watch, "/etc/passwd"))


if __name__ == "__main__":
    unittest.main()
