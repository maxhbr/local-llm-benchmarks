#!/usr/bin/env python3
"""Copy stdin to a log file, surviving mid-run replacement of that file.

Long benchmark runs pipe their output through tee into a path under
benchmarks/, which is tracked by git.  A rebase, merge or checkout in the
middle of a run can replace the file on disk (unlink + create): a plain
`tee` keeps writing to the now-unlinked inode, so the rest of the run is
lost from the visible path.

This helper behaves like `tee -a <path>`, except that before every write it
checks whether the path still names the inode it has open.  If the file was
replaced or removed it reopens the path (recreating parent directories if
needed) and keeps appending, so no output is dropped.  It also keeps
writing to stdout; if the downstream stage closes the pipe the log still
receives the rest of the run.

Usage: ... | lib/log-tee.py <path>
"""

import os
import sys
import time


def open_log(path):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)


def note(msg):
    line = "[log-tee] %s\n" % msg
    sys.stderr.write(line)
    sys.stderr.flush()
    return ("\n" + line).encode()


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("usage: log-tee.py <path>\n")
        return 2
    path = sys.argv[1]
    fd = open_log(path)
    try:
        while True:
            chunk = os.read(0, 65536)
            if not chunk:
                break
            try:
                st_path = os.stat(path)
            except FileNotFoundError:
                os.close(fd)
                fd = open_log(path)
                os.write(fd, note("log file was removed; recreated %s" % path))
            else:
                st_fd = os.fstat(fd)
                if (st_path.st_dev, st_path.st_ino) != (st_fd.st_dev, st_fd.st_ino):
                    os.close(fd)
                    fd = open_log(path)
                    os.write(fd, note(
                        "log file was replaced on disk (git checkout/merge/rebase?); "
                        "reopened %s at %s" % (path, time.strftime("%Y-%m-%d %H:%M:%S"))))
            os.write(fd, chunk)
            # Like tee: forward to stdout too.  A dead downstream stage
            # (summary_filter, head, ...) must not stop us logging.
            try:
                os.write(1, chunk)
            except BrokenPipeError:
                pass
    finally:
        os.close(fd)
    return 0


if __name__ == "__main__":
    sys.exit(main())
