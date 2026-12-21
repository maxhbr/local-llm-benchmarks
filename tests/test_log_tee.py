"""Tests for lib/log-tee.py (tee that survives the log file being replaced)."""

from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest


HELPER = Path(__file__).resolve().parents[1] / "lib" / "log-tee.py"


def run_proc(log, stdin_bytes=b""):
    return subprocess.Popen(
        [sys.executable, str(HELPER), str(log)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


class LogTeeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.log = self.dir / "sub" / "run.log"

    def tearDown(self):
        self.tmp.cleanup()

    def test_creates_parent_dirs_and_forwards_to_stdout(self):
        p = run_proc(self.log)
        out, err = p.communicate(b"hello\n")
        self.assertEqual(p.returncode, 0)
        self.assertEqual(out, b"hello\n")
        self.assertEqual(self.log.read_bytes(), b"hello\n")
        self.assertEqual(err, b"")

    def test_survives_file_replacement(self):
        p = run_proc(self.log)
        p.stdin.write(b"before\n")
        p.stdin.flush()
        # Give the helper a moment to consume the chunk, then replace the
        # file the way git does (unlink + create new inode).
        for _ in range(100):
            if self.log.exists() and self.log.read_bytes() == b"before\n":
                break
            import time
            time.sleep(0.02)
        os.unlink(self.log)
        self.log.write_bytes(b"merged content\n")
        p.stdin.write(b"after\n")
        p.stdin.flush()
        p.stdin.close()
        p.wait(timeout=5)
        self.assertEqual(p.returncode, 0)
        data = self.log.read_bytes()
        self.assertIn(b"merged content\n", data)
        self.assertTrue(data.endswith(b"after\n"), data)
        self.assertIn(b"replaced on disk", data)
        self.assertIn(b"replaced on disk", p.stderr.read())

    def test_recreates_removed_file(self):
        p = run_proc(self.log)
        p.stdin.write(b"one\n")
        p.stdin.flush()
        import time
        for _ in range(100):
            if self.log.exists() and self.log.read_bytes() == b"one\n":
                break
            time.sleep(0.02)
        self.log.unlink()
        self.log.parent.rmdir()
        p.stdin.write(b"two\n")
        p.stdin.flush()
        p.stdin.close()
        p.wait(timeout=5)
        self.assertEqual(p.returncode, 0)
        self.assertIn(b"two\n", self.log.read_bytes())

    def test_keeps_logging_when_stdout_pipe_closes(self):
        # Downstream (e.g. summary_filter) dying must not stop the log.
        p = subprocess.Popen(
            [sys.executable, str(HELPER), str(self.log)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        p.stdin.write(b"first\n")
        p.stdin.flush()
        p.stdout.close()  # reader gone: child's next stdout write gets EPIPE
        import time
        for _ in range(100):
            if self.log.exists() and b"first\n" in self.log.read_bytes():
                break
            time.sleep(0.02)
        p.stdin.write(b"second\n")
        p.stdin.close()
        p.wait(timeout=5)
        self.assertEqual(p.returncode, 0)
        self.assertIn(b"second\n", self.log.read_bytes())


if __name__ == "__main__":
    unittest.main()
