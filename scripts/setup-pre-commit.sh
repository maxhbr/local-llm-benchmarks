#!/usr/bin/env bash
# setup-pre-commit.sh — install git hooks for this repository.
#
# Currently installs:
#   pre-commit: rejects commits with staged files larger than 50 MB
#               (GitHub's warning limit; the hard limit is 100 MB).
#
# Usage: ./scripts/setup-pre-commit.sh [--force]
#   --force  overwrite an existing, non-managed hook without asking.

set -euo pipefail

repo_root=$(git rev-parse --show-toplevel)
hook_dir="$repo_root/.git/hooks"
limit_bytes=$((50 * 1024 * 1024)) # 50 MB
marker="# managed by scripts/setup-pre-commit.sh"

force=0
[ "${1:-}" = "--force" ] && force=1

mkdir -p "$hook_dir"

hook="$hook_dir/pre-commit"

if [ -e "$hook" ] && ! grep -qF "$marker" "$hook"; then
    if [ "$force" -eq 1 ]; then
        echo "Warning: overwriting existing pre-commit hook (use of --force)."
    else
        echo "Refusing to overwrite existing $hook (it was not installed by this script)." >&2
        echo "Re-run with --force to replace it." >&2
        exit 1
    fi
fi

cat >"$hook" <<EOF
#!/usr/bin/env bash
$marker
# Reject commits containing staged files larger than 50 MB (GitHub's limit).

set -euo pipefail

LIMIT_BYTES=$limit_bytes
failed=0

while IFS= read -r -d '' file; do
    # Skip files deleted in this commit (they carry no size).
    [ -e "\$file" ] || continue
    # Size of the staged blob, not the working-tree version.
    blob=\$(git ls-files -s -- "\$file" | awk '{print \$2}')
    size=\$(git cat-file -s "\$blob")
    if [ "\$size" -gt "\$LIMIT_BYTES" ]; then
        echo "ERROR: '\$file' is \$((size / 1024 / 1024)) MB, exceeding the 50 MB limit." >&2
        failed=1
    fi
done < <(git diff --cached --name-only -z --diff-filter=d)

if [ "\$failed" -ne 0 ]; then
    echo "" >&2
    echo "Commit aborted. Remove the large file(s), or track them with git lfs" >&2
    echo "(https://git-lfs.com) instead." >&2
    exit 1
fi

exit 0
EOF

chmod +x "$hook"
echo "Installed pre-commit hook at $hook"
