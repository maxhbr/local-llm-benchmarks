"""Tests for scripts/llama-benchy-md-to-csv.py, focused on the run date.

The dashboard's "after date" filter compares `date`, so it must come from the
run directory the .md links to, never from the conversion time.
"""

import csv
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "llama-benchy-md-to-csv.py"

TABLE = """## llama-benchy

| model | test | t/s (total) | t/s (req) | peak t/s | peak t/s (req) | ttfr (ms) | est_ppt (ms) | e2e_ttft (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rtx5090:Qwen3-Q4 | pp2048 @ d0 (c1) | 3000.00 ± 1.00 | 100.00 ± 0.10 | | | 100.00 ± 1.00 | 90.00 ± 1.00 | 110.00 ± 1.00 |
| rtx5090:Qwen3-Q4 | tg128 @ d0 (c1) | 50.00 ± 0.10 | 50.00 ± 0.10 | 60.00 ± 0.10 | 60.00 ± 0.10 | | | |
"""


def load_module():
    spec = importlib.util.spec_from_file_location("llama_csv", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


llama_csv = load_module()


class RunStampTests(unittest.TestCase):
    def test_date_comes_from_the_run_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / "model" / "llama-benchy" / "20260626-171532"
            run_dir.mkdir(parents=True)
            md = run_dir / "result.md"
            md.write_text(TABLE)
            # The dashboard reads <model>/llama-benchy.md, a link to the run.
            link = Path(tmp) / "model" / "llama-benchy.md"
            link.symlink_to(md)
            self.assertEqual(llama_csv.run_stamp(link), ("2026-06-26", "20260626-171532"))
            self.assertEqual(llama_csv.run_stamp(md), ("2026-06-26", "20260626-171532"))

    def test_file_outside_a_run_directory_has_no_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            md = Path(tmp) / "handwritten.md"
            md.write_text(TABLE)
            self.assertEqual(llama_csv.run_stamp(md), ("", ""))

    def test_non_date_directory_is_not_guessed(self):
        with tempfile.TemporaryDirectory() as tmp:
            md = Path(tmp) / "model" / "llama-benchy" / "latest" / "result.md"
            md.parent.mkdir(parents=True)
            md.write_text(TABLE)
            self.assertEqual(llama_csv.run_stamp(md), ("", ""))


class CsvShapeTests(unittest.TestCase):
    def convert(self, md: Path) -> list[dict]:
        rows = list(llama_csv.iter_rows(md, "model", llama_csv.run_stamp(md)))
        out = io.StringIO()
        llama_csv.write_csv(rows, out)
        return list(csv.DictReader(io.StringIO(out.getvalue())))

    def test_header_carries_date_and_run_next_to_model(self):
        self.assertEqual(llama_csv.CSV_HEADER[:4], ["model", "date", "run", "test"])

    def test_rows_carry_the_run_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / "model" / "llama-benchy" / "20260711-125128"
            run_dir.mkdir(parents=True)
            md = run_dir / "result.md"
            md.write_text(TABLE)
            rows = self.convert(md)
            self.assertEqual(len(rows), 2)
            for row in rows:
                self.assertEqual(row["date"], "2026-07-11")
                self.assertEqual(row["run"], "20260711-125128")
                self.assertEqual(row["model"], "model")
            self.assertEqual([r["test"] for r in rows], ["pp2048", "tg128"])
            self.assertEqual(rows[0]["t/s"], "3000.00")
            self.assertEqual(rows[0]["t/s_err"], "1.00")

    def test_undated_rows_have_empty_date_and_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            md = Path(tmp) / "handwritten.md"
            md.write_text(TABLE)
            rows = self.convert(md)
            self.assertEqual([(r["date"], r["run"]) for r in rows], [("", ""), ("", "")])


if __name__ == "__main__":
    unittest.main()
