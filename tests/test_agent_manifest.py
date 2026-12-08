"""Stdlib tests for agent history identity, legacy fallback, and update wiring."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "scripts" / "generate-agent-bench-manifest.py"
SPEC = importlib.util.spec_from_file_location("agent_manifest", SCRIPT)
manifest = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manifest)

RUN = "20260717-132955"
OTHER_RUN = "20260718-021427"
API_MODEL = "localhost:22545:localhost:22545"
METRICS = {
    "runs": 10, "turn_1_tps": 12.5, "turn_2_tps": 9.5,
    "json_valid_rate": 0.9, "tool_name_ok_rate": 0.8,
    "math_conversion_rate": 0.7, "final_success_rate": 0.6,
    "temp0_final_response": "42", "errors": ["one failure"],
    "deterministic": False,
}


class AgentManifestTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.bench = self.base / "custom benchmarks"
        self.root = self.bench / "_agent-bench-scoreboards"
        self.root.mkdir(parents=True)

    def write_json(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def history(self, folder_name, run=RUN, key=API_MODEL, metrics=None, **meta):
        directory = self.bench / folder_name / "agent-bench" / run
        self.write_json(directory / "metrics.json", METRICS if metrics is None else metrics)
        self.write_json(directory / "meta.json", {
            "model": key, "run_name": folder_name, **meta,
        })
        return directory

    def scoreboard(self, run=RUN, data=None):
        return self.write_json(self.root / run / "scoreboard.json",
                               {API_MODEL: METRICS} if data is None else data)

    def build(self):
        return manifest.build_manifest(self.root)

    def assert_normalized(self, entry, run, key, metrics):
        for field, expected in manifest.normalize_entry(run, key, metrics).items():
            self.assertEqual(entry[field], expected, field)

    def test_different_aliases_with_shared_localhost_model_keep_their_histories(self):
        self.history("gfx1151-Model-A", run_name="gfx1151:Model-A", api_key="secret-A")
        self.history("gfx1151-Model-B", OTHER_RUN, run_name="gfx1151:Model-B",
                     endpoint="http://localhost:22545/v1", api_key="secret-B")
        self.scoreboard()
        self.scoreboard(OTHER_RUN)

        result = self.build()
        self.assertEqual(result["count"], 2)
        self.assertEqual(result["skipped"], [])
        entries = {entry["folder"]: entry for entry in result["runs"]}
        for folder, run, alias in (("gfx1151-Model-A", RUN, "gfx1151:Model-A"),
                                   ("gfx1151-Model-B", OTHER_RUN, "gfx1151:Model-B")):
            entry = entries[folder]
            self.assert_normalized(entry, run, API_MODEL, METRICS)
            self.assertEqual(entry["run_name"], alias)
            self.assertEqual(entry["source_path"], f"{folder}/agent-bench/{run}/metrics.json")
            self.assertNotIn("meta", entry)
        serialized = json.dumps(result)
        self.assertNotIn("secret-", serialized)
        self.assertNotIn("api_key", serialized)
        self.assertNotIn("endpoint", serialized)

    def test_duplicates_are_suppressed_only_by_exact_run_and_raw_key_not_folder(self):
        self.history("Model-A", metrics={"final_success_rate": 0.1})
        self.history("Model-B", metrics={"final_success_rate": 0.9})
        self.scoreboard(data={API_MODEL: {"final_success_rate": 0.5},
                              "different:api-name": {"final_success_rate": 0.2}})
        self.scoreboard(OTHER_RUN, {API_MODEL: {"final_success_rate": 0.3}})

        result = self.build()
        self.assertEqual(result["count"], 4)
        histories = [entry for entry in result["runs"] if "folder" in entry]
        self.assertEqual({entry["folder"] for entry in histories}, {"Model-A", "Model-B"})
        self.assertEqual({entry["final_success_rate"] for entry in histories}, {0.1, 0.9})
        legacy = [entry for entry in result["runs"] if "folder" not in entry]
        self.assertEqual({(entry["run"], entry["raw_key"]) for entry in legacy},
                         {(RUN, "different:api-name"), (OTHER_RUN, API_MODEL)})

    def test_legacy_fallback_never_infers_alias_from_api_model_in_another_run(self):
        self.history("Actual-Alias")
        legacy_metrics = {"final_success": True, "json_valid": False,
                          "math_conversion_correct": True, "error": "legacy error"}
        self.scoreboard(OTHER_RUN, {API_MODEL: legacy_metrics})

        result = self.build()
        self.assertEqual(result["count"], 2)
        legacy = next(entry for entry in result["runs"] if entry["run"] == OTHER_RUN)
        self.assert_normalized(legacy, OTHER_RUN, API_MODEL, legacy_metrics)
        self.assertEqual(legacy["schema"], "v1")
        self.assertNotIn("folder", legacy)
        self.assertNotIn("run_name", legacy)
        self.assertEqual(legacy["source_path"],
                         f"_agent-bench-scoreboards/{OTHER_RUN}/scoreboard.json")

    def test_metrics_only_keeps_folder_and_diagnoses_missing_meta_without_guessing_model(self):
        directory = self.history("metrics-only")
        (directory / "meta.json").unlink()
        self.scoreboard()

        result = self.build()
        self.assertEqual(result["count"], 2)  # No known raw_key to suppress the scoreboard.
        entry = next(entry for entry in result["runs"] if "folder" in entry)
        self.assert_normalized(entry, RUN, "", METRICS)
        self.assertEqual(entry["folder"], "metrics-only")
        self.assertEqual(entry["run_name"], "metrics-only")
        self.assertEqual(entry["source_path"], f"metrics-only/agent-bench/{RUN}/metrics.json")
        self.assertTrue(any(f"metrics-only/agent-bench/{RUN}/meta.json:" in message
                            for message in result["skipped"]))

    def test_corrupt_metadata_does_not_discard_valid_metrics(self):
        bad_metadata = ("{broken", "[]", "null", "{}",
                        '{"model": [], "run_name": 42}',
                        '{"model": " ", "run_name": null}')
        for index, text in enumerate(bad_metadata):
            directory = self.history(f"bad-meta-{index}")
            (directory / "meta.json").write_text(text, encoding="utf-8")
        directory = self.history("bad-meta-encoding")
        (directory / "meta.json").write_bytes(b"\xff")

        result = self.build()
        self.assertEqual(result["count"], len(bad_metadata) + 1)
        for entry in result["runs"]:
            self.assert_normalized(entry, RUN, "", METRICS)
            self.assertEqual(entry["run_name"], entry["folder"])
            self.assertTrue(any(f"{entry['folder']}/agent-bench/{RUN}/meta.json:" in message
                                for message in result["skipped"]))

    def test_normalizes_all_historical_metrics_schemas_including_empty(self):
        examples = ({}, {"something": 42},
                    {"final_success": False, "json_valid": True,
                     "math_conversion_correct": False, "error": "old failure"},
                    {"final_success_rate": 0.75, "errors": ["failure"]}, METRICS)
        for index, metrics in enumerate(examples):
            self.history(f"schema-{index}", metrics=metrics)
        result = self.build()
        self.assertEqual(result["count"], len(examples))
        self.assertEqual(result["skipped"], [])
        for entry in result["runs"]:
            index = int(entry["folder"].split("-")[-1])
            self.assert_normalized(entry, RUN, API_MODEL, examples[index])
        self.assertEqual({entry["schema"] for entry in result["runs"]},
                         {"empty", "unknown", "v1", "v2", "v3"})

    def test_missing_or_corrupt_metrics_skip_history_but_preserve_scoreboard(self):
        for index, text in enumerate(("{broken", "", "[]", "null")):
            directory = self.history(f"bad-metrics-{index}")
            (directory / "metrics.json").write_text(text, encoding="utf-8")
        directory = self.history("missing-metrics")
        (directory / "metrics.json").unlink()
        directory = self.history("invalid-encoding")
        (directory / "metrics.json").write_bytes(b"\xff")
        self.scoreboard()

        result = self.build()
        self.assertEqual(result["count"], 1)
        self.assertNotIn("folder", result["runs"][0])
        self.assert_normalized(result["runs"][0], RUN, API_MODEL, METRICS)
        self.assertEqual(len(result["skipped"]), 6)
        self.assertTrue(all("metrics.json:" in message for message in result["skipped"]))

    def test_corrupt_scoreboards_are_diagnosed_and_empty_placeholder_is_preserved(self):
        for name, text in (("broken", "{bad"), ("empty-file", ""), ("array", "[]")):
            path = self.scoreboard(name)
            path.write_text(text, encoding="utf-8")
        (self.root / "missing").mkdir()
        self.scoreboard("empty-object", {})
        self.scoreboard(data={"broken-entry": [], "valid-model": {"final_success": True}})

        result = self.build()
        self.assertEqual(result["count"], 2)
        self.assertEqual(len(result["skipped"]), 5)
        empty = next(entry for entry in result["runs"] if entry["run"] == "empty-object")
        self.assertEqual(empty["schema"], "empty")
        self.assertEqual(empty["raw_key"], "")
        self.assertEqual(empty["errors"], [])
        self.assertEqual(empty["source_path"],
                         "_agent-bench-scoreboards/empty-object/scoreboard.json")
        self.assertEqual(next(entry for entry in result["runs"] if entry["run"] == RUN)
                         ["final_success_rate"], 1.0)

    def test_symlink_aliases_and_unsafe_directory_components_are_ignored(self):
        directory = self.history("real-folder")
        (self.bench / "folder-alias").symlink_to(directory.parent.parent, target_is_directory=True)
        (directory.parent / "latest").symlink_to(directory, target_is_directory=True)
        bench_alias = self.bench / "bench-alias"
        bench_alias.mkdir()
        (bench_alias / "agent-bench").symlink_to(directory.parent, target_is_directory=True)
        linked_metrics = self.history("linked-metrics") / "metrics.json"
        linked_metrics.unlink()
        linked_metrics.symlink_to(directory / "metrics.json")
        linked_meta = self.history("linked-meta") / "meta.json"
        linked_meta.unlink()
        linked_meta.symlink_to(directory / "meta.json")
        scoreboard = self.scoreboard()
        (self.root / "run-alias").symlink_to(scoreboard.parent, target_is_directory=True)
        linked_scoreboard = self.scoreboard("linked-scoreboard")
        linked_scoreboard.unlink()
        linked_scoreboard.symlink_to(scoreboard)
        for unsafe in ("bad:folder", "bad\\folder", "bad?folder", "%2e%2e", "bad\nfolder"):
            self.history(unsafe)
            self.history("unsafe-runs", run=unsafe)
            self.scoreboard(unsafe)

        result = self.build()
        self.assertEqual(result["count"], 2)
        self.assertEqual({entry["folder"] for entry in result["runs"]},
                         {"real-folder", "linked-meta"})
        self.assertTrue(any("symlink ignored" in message for message in result["skipped"]))
        self.assertTrue(any("unsafe path component" in message for message in result["skipped"]))
        for entry in result["runs"]:
            self.assertTrue(all(manifest.safe_component(part)
                                for part in entry["source_path"].split("/")))
            self.assertTrue((self.bench / entry["source_path"]).is_file())

    def test_metadata_never_supplies_source_path_or_folder(self):
        self.history("actual-folder", folder="../elsewhere", run_name="../../alias",
                     source_path="https://example.test/metrics.json")
        entry = self.build()["runs"][0]
        self.assertEqual(entry["folder"], "actual-folder")
        self.assertEqual(entry["run_name"], "../../alias")  # Display value, never a path.
        self.assertEqual(entry["source_path"], f"actual-folder/agent-bench/{RUN}/metrics.json")
        for component in ("", ".", "..", "a/b", "a\\b", "a:b", "a#b", "a?b", "a%b", "a\x00b"):
            self.assertFalse(manifest.safe_component(component), component)

    def test_empty_roots_and_missing_scoreboard_root_do_not_abort(self):
        result = self.build()
        self.assertEqual(result["count"], 0)
        self.assertEqual(result["runs"], [])
        self.assertEqual(result["skipped"], [])
        self.root.rmdir()
        self.history("history-without-legacy-root")
        result = self.build()
        self.assertEqual(result["count"], 1)
        self.assertTrue(any("_agent-bench-scoreboards:" in message for message in result["skipped"]))

    def test_cli_uses_supplied_legacy_root_and_its_parent_not_cwd_or_repo(self):
        self.history("custom-root-history")
        self.root.rename(self.bench / "_custom-scoreboards")
        self.root = self.bench / "_custom-scoreboards"
        self.scoreboard(OTHER_RUN)
        cwd = self.base / "unrelated-cwd"
        cwd.mkdir()
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--root", os.path.relpath(self.root, cwd)],
            cwd=cwd, capture_output=True, text=True, check=True,
        )
        output = self.root / "manifest.json"
        self.assertIn("2 entries", result.stdout)
        data = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(data["count"], 2)
        self.assertEqual({entry["source_path"] for entry in data["runs"]},
                         {f"custom-root-history/agent-bench/{RUN}/metrics.json",
                          f"_custom-scoreboards/{OTHER_RUN}/scoreboard.json"})

    def test_update_script_creates_optional_root_and_passes_custom_benchmark_directory(self):
        self.root.rmdir()  # Scoreboards are optional in a fresh benchmark directory.
        log = self.base / "commands.jsonl"
        fake_python = self.base / "fake-python"
        fake_python.write_text(
            f"#!{sys.executable}\n"
            "import json, os, pathlib, sys\n"
            "args = sys.argv[1:]\n"
            "if args[0].endswith('generate-agent-bench-manifest.py'):\n"
            "    assert pathlib.Path(args[args.index('--root') + 1]).is_dir()\n"
            "with open(os.environ['COMMAND_LOG'], 'a') as stream:\n"
            "    stream.write(json.dumps(args) + '\\n')\n", encoding="utf-8",
        )
        fake_python.chmod(0o755)
        result = subprocess.run(
            ["bash", str(REPO / "scripts" / "benchmarks.update.sh"), "--no-serve", str(self.bench)],
            cwd=self.base, env={**os.environ, "PYTHON": str(fake_python), "COMMAND_LOG": str(log)},
            capture_output=True, text=True, check=True,
        )
        commands = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(commands), 7)
        self.assertEqual(commands[4], ["scripts/generate-agent-bench-manifest.py", "--root",
                                      str(self.root)])
        self.assertTrue(self.root.is_dir())
        self.assertFalse((self.root / "manifest.json").exists())  # Fake interpreter, no regeneration.
        for index in range(1, 8):
            self.assertIn(f"{index}/8", result.stdout)
        self.assertNotIn("8/8", result.stdout)


if __name__ == "__main__":
    unittest.main()
