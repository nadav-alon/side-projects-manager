#!/usr/bin/env bash
set -euo pipefail

# Re-runs the ADR number check on every open pull request's merge result
# with the master that exists now, and reports it as a commit status on the
# pull request's head, so nobody has to push to it. Run from a checkout of
# master with full history and `origin` pointing at the repository. Nothing from
# a pull request is checked out or run; see below.

# Deliberately the name of the "ADR numbers are unique" step in ci.yml, so a
# rename there must be made here too (and in this script's test).
CONTEXT="ADR numbers are unique"
check_script="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)/scripts/check-adr-numbers.ts"
base="$(git rev-parse HEAD)"
run_url="${GITHUB_SERVER_URL:-https://github.com}/$REPO/actions/runs/${GITHUB_RUN_ID:-0}"

report() {  # sha, state, description
  gh api "repos/$REPO/statuses/$1" \
    -f state="$2" -f context="$CONTEXT" -f description="${3:0:140}" \
    -f target_url="$run_url" >/dev/null
}

# A pull request's files are only ever data here: its merge result is built as
# a tree object and never checked out, so the working tree stays the default
# branch's and the checker that runs is the default branch's own. Only the
# names under docs/adr/ are read from the pull request; they become empty files
# in a scratch directory for the checker to list.
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# Same cap as rebase.sh's listings; open pull requests past it go unchecked.
while read -r number sha; do
  git fetch --quiet origin "pull/$number/head"
  status=0
  tree="$(git merge-tree --write-tree --no-messages "$base" "$sha")" || status=$?
  if [ "$status" -eq 1 ]; then
    # There is no merge result to check; replace any earlier status on this head.
    report "$sha" error "Not checked: merge conflict"
    continue
  elif [ "$status" -ne 0 ]; then
    echo "merging pull request $number failed for a reason other than a conflict" >&2
    exit 1
  fi
  tree="${tree%%$'\n'*}"
  rm -rf "$scratch/adr"
  mkdir "$scratch/adr"
  # The listing goes to a file first, not through a process substitution, so a
  # failing git ls-tree aborts the run instead of posting success on a tree
  # never read. A merge result with no docs/adr/ lists as empty and so claims
  # no number twice: success, on purpose, since nothing there can clash.
  git ls-tree -z --name-only "$tree" docs/adr/ >"$scratch/names"
  while IFS= read -r -d '' name; do
    : >"$scratch/adr/${name#docs/adr/}"
  done <"$scratch/names"
  if problems="$(node "$check_script" "$scratch/adr" 2>&1)"; then
    report "$sha" success "No ADR number is claimed twice"
  else
    echo "pull request $number:"
    echo "$problems"
    # The description is too short for file names; the run log carries them.
    numbers="$(grep -oE '^ADR [0-9]+' <<<"$problems" | paste -sd, -)"
    report "$sha" failure "$numbers claimed twice; file names are in the run log"
  fi
done < <(gh pr list --repo "$REPO" --state open --limit 500 --json number,headRefOid \
  --jq '.[] | "\(.number) \(.headRefOid)"')
