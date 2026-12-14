#!/usr/bin/env bash
# remove-big-files.sh — rewrite history to remove accidentally committed
# large files (files over 50 MB, GitHub's limit).
#
# Rewrites every commit on the current branch that contains an oversized
# file, stripping the file from history. Commits that become empty after
# removal are dropped.
#
# SAFETY: refuses to rewrite history that origin already knows about
# (any commit reachable from refs/remotes/origin/*), because rewriting
# pushed commits requires a force-push and breaks collaborators.
# Override with --force.
#
# Usage:
#   ./scripts/remove-big-files.sh [options]
#
# Options:
#   --limit MB     Size threshold in MB (default: 50)
#   --path PATH    Remove this specific path (glob patterns allowed),
#                  regardless of size. Repeatable.
#   --dry-run      Only report what would be removed, rewrite nothing.
#   --force        Rewrite even if affected commits are known to origin.
#   --no-backup    Do not create the pre-rewrite backup ref/tag.
#   -h, --help     Show this help.

set -euo pipefail

LIMIT_MB=50
FORCE=0
DRY_RUN=0
BACKUP=1
PATHS=()

usage() { sed -n '2,20p' "$0"; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
    case "$1" in
        --limit)   LIMIT_MB="$2"; shift 2 ;;
        --path)    PATHS+=("$2"); shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        --force)   FORCE=1; shift ;;
        --no-backup) BACKUP=0; shift ;;
        -h|--help) usage 0 ;;
        *) echo "Unknown option: $1" >&2; usage 1 ;;
    esac
done

LIMIT_BYTES=$((LIMIT_MB * 1024 * 1024))
repo_root=$(git rev-parse --show-toplevel)
cd "$repo_root"

branch=$(git rev-parse --abbrev-ref HEAD)
upstream_branch=$(git rev-parse --abbrev-ref --symbolic-full-name @{upstream} 2>/dev/null || true)

# ---------------------------------------------------------------------------
# 1. Find offending paths: explicit --path args plus any blob over the limit
#    reachable from HEAD.
# ---------------------------------------------------------------------------
declare -A bad_paths=()
found_any=0

add_path() { bad_paths["$1"]=1; found_any=1; }

for p in "${PATHS[@]:-}"; do
    [ -n "$p" ] && add_path "$p"
done

while IFS= read -r line; do
    # <size in bytes>\t<path>  (rev-list ... --objects gives the path after the blob)
    size=${line%%	*}
    path=${line#*	}
    if [ -z "${bad_paths[$path]:-}" ]; then
        add_path "$path"
    fi
done < <(
    git rev-list --objects HEAD \
        --filter=object:type=blob 2>/dev/null \
    | git cat-file --batch-check='%(objectname) %(objecttype) %(objectsize) %(rest)' \
    | awk -v limit="$LIMIT_BYTES" '$2 == "blob" && $3 > limit && $4 != "" {print $3 "\t" $4}'
)

if [ "$found_any" -eq 0 ]; then
    echo "No files over ${LIMIT_MB} MB found in history. Nothing to do."
    exit 0
fi

echo "Offending paths:"
for p in "${!bad_paths[@]}"; do echo "  $p"; done
echo

# ---------------------------------------------------------------------------
# 2. Find commits containing those paths.
# ---------------------------------------------------------------------------
commits=$(git log --format=%H -- "${!bad_paths[@]}")
commit_count=$(echo "$commits" | wc -l)

echo "Found $commit_count commit(s) on '$branch' containing the above."
echo

if [ "$DRY_RUN" -eq 1 ]; then
    echo "Dry run: no changes made."
    echo "Commits that would be rewritten:"
    git log --oneline --reverse -- "${!bad_paths[@]}"
    exit 0
fi

# ---------------------------------------------------------------------------
# 3. Safety check: refuse if any affected commit is known to origin,
#    unless --force.
# ---------------------------------------------------------------------------
if [ "$FORCE" -eq 0 ]; then
    # Commits reachable from any remote-tracking ref (origin).
    if [ -n "$(git for-each-ref --format='%(refname)' refs/remotes/origin)" ]; then
        pushed=$(comm -12 \
            <(echo "$commits" | sort) \
            <(git rev-list --remotes=origin | sort))
        if [ -n "$pushed" ]; then
            echo "ABORT: the following affected commits are already known to origin:" >&2
            echo "$pushed" | sed 's/^/  /' >&2
            echo >&2
            echo "Rewriting pushed history requires a force-push and will break" >&2
            echo "collaborators. Re-run with --force if you are sure." >&2
            exit 1
        fi
    fi
fi

# ---------------------------------------------------------------------------
# 4. Backup.
# ---------------------------------------------------------------------------
if [ "$BACKUP" -eq 1 ]; then
    # Deliberately NOT a tag: --tag-name-filter cat below would rewrite tags,
    # which would defeat the backup. refs/pre-rewrite/* is left untouched
    # by filter-branch and never gets pushed.
    backup_ref="refs/pre-rewrite/$(date +%Y%m%d-%H%M%S)"
    git update-ref "$backup_ref" HEAD
    echo "Backup ref created: $backup_ref"
    echo "(Restore with: git reset --hard $backup_ref"
    echo " Delete it once you are satisfied: git update-ref -d $backup_ref)"
    echo
fi

# ---------------------------------------------------------------------------
# 5. Rewrite with git filter-branch (no external dependencies; the sandbox
#    does not have git-filter-repo installed).
# ---------------------------------------------------------------------------
index_filter_script=$(mktemp)
trap 'rm -f "$index_filter_script"' EXIT

{
    echo '#!/usr/bin/env bash'
    echo 'set -euo pipefail'
    for p in "${!bad_paths[@]}"; do
        printf 'git rm -r --cached -q --ignore-unmatch -- %q\n' "$p"
    done
} > "$index_filter_script"
chmod +x "$index_filter_script"

echo "Rewriting history..."
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f \
    --index-filter "bash $index_filter_script" \
    --prune-empty \
    --tag-name-filter cat \
    -- HEAD

echo
echo "Done. History rewritten on '$branch'."

if [ -n "$upstream_branch" ]; then
    echo "Next steps:"
    if [ "$FORCE" -eq 1 ]; then
        echo "  git push --force-with-lease $upstream_branch   # origin knew the old commits"
    else
        echo "  git push $upstream_branch"
    fi
else
    echo "No upstream configured for '$branch'; push when ready."
fi

echo
if [ "$BACKUP" -eq 1 ]; then
    echo "Note: the old history is still reachable via $backup_ref"
    echo "and refs/original/* (filter-branch's own backup). Delete both"
    echo "before running gc, or the large blobs stay on disk."
fi
echo
echo "To reclaim local disk space afterwards:"
echo "  git reflog expire --expire=now --all && git gc --prune=now --aggressive"
