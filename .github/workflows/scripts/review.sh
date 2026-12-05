#!/usr/bin/env bash
set -euo pipefail

# Both read by review.yml's "Reply with the failure" step: the command that
# broke, and what it said. Stderr is teed so it still reaches the run log.
exec 2> >(tee "${RUNNER_TEMP}/review-stderr.txt" >&2)
trap 'printf "%s\n" "$BASH_COMMAND" > "${RUNNER_TEMP}/review-command.txt"' ERR

trimmed="$(printf '%s' "$COMMENT_BODY" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
if [[ "$trimmed" != "/review" || "$IS_PULL_REQUEST" != "true" ]]; then
  exit 0
fi

# The REST issue-comments endpoint, not `gh issue comment`: the comment is on
# a pull request, whose number `gh issue` refuses.
reply() {
  gh api "repos/$REPO/issues/$ISSUE_NUMBER/comments" -f body="$1" >/dev/null
}

# The error a best-effort call wrote, as one line fit for a comment.
flatten_err() {
  local why; why="$(<"$1")"
  printf '%s' "${why//$'\n'/ }"
}

# GitHub's nine closing keywords up to the `#`, starting at a word boundary.
# Matched case-insensitively.
CLOSING_KEYWORD='(^|[^[:alnum:]_])(close[sd]?|fix(e[sd])?|resolve[sd]?)[[:space:]]*:?[[:space:]]*#'

pull_request_json="$(gh pr view "$ISSUE_NUMBER" --repo "$REPO" --json number,state,body,url,isDraft)"
pull_request_state="$(jq -r .state <<<"$pull_request_json")"
pull_request_url="$(jq -r .url <<<"$pull_request_json")"
ticket_number="$(grep -ioE "${CLOSING_KEYWORD}[0-9]+" <<<"$(jq -r .body <<<"$pull_request_json")" \
  | head -n1 | grep -oE '[0-9]+' || true)"

fail_reason=""
if [[ "$pull_request_state" != "OPEN" ]]; then
  fail_reason="that pull request is not open (state: $pull_request_state), so there is nothing to review."
elif [[ "$(jq -r .isDraft <<<"$pull_request_json")" != "true" ]]; then
  fail_reason="that pull request is not a draft, so there is nothing to review."
elif [[ -z "$ticket_number" ]]; then
  fail_reason="its body names no Closes/Fixes/Resolves #N, so I can't tell which ticket it is for."
fi
if [[ -n "$fail_reason" ]]; then
  reply "Can't open a review ticket here: $fail_reason"
  exit 0
fi

expected_line="Review $pull_request_url, the draft pull request opened for #$ticket_number."
existing_number="$(gh issue list --repo "$REPO" --state open --json number,body --limit 500 \
  | jq -r --arg line "$expected_line" '[.[] | select(.body | contains($line))][0].number // empty')"
if [[ -n "$existing_number" ]]; then
  reply "There is already an open review ticket for this: #$existing_number."
  exit 0
fi

title="Review the draft pull request for #$ticket_number"
body="$expected_line"

# Best effort: refused where the label already exists, which is the usual case.
gh label create ready-for-agent --repo "$REPO" \
  --description "Fully specified, ready for an AFK agent" >/dev/null 2>&1 || true

# A refusal here is review.yml's "Reply with the failure" step's to report,
# which knows to say nothing was created.
create_out="$(gh issue create --repo "$REPO" --title "$title" --body "$body" --label ready-for-agent)"
new_url="$(printf '%s' "$create_out" | tail -n1 | tr -d '[:space:]')"
new_number="$(grep -oE '[0-9]+$' <<<"$new_url")"

# The issue exists by now, so a refused link is reported rather than failed
# on; the reply says which fallback, if any, took its place.
link_note=""
link_err="${RUNNER_TEMP}/review-link-err.txt"
if ! issue_id="$(gh api "repos/$REPO/issues/$new_number" --jq .id 2>"$link_err")" \
  || ! gh api --method POST "repos/$REPO/issues/$ticket_number/sub_issues" -F "sub_issue_id=$issue_id" >/dev/null 2>"$link_err"; then
  link_why="$(flatten_err "$link_err")"
  if gh issue edit "$new_number" --repo "$REPO" --body "Part of #$ticket_number."$'\n\n'"$body" >/dev/null 2>"$link_err"; then
    link_note=" It isn't linked as a sub-issue of #$ticket_number (${link_why}), so its body opens with \`Part of #$ticket_number.\` instead."
  else
    edit_why="$(flatten_err "$link_err")"
    link_note=" It isn't linked to #$ticket_number at all: the sub-issue link was refused (${link_why}), and so was adding \`Part of #$ticket_number.\` to its body (${edit_why}). Link it by hand."
  fi
fi

gh api "repos/$REPO/issues/comments/$COMMENT_ID/reactions" -f content=eyes >/dev/null 2>&1 || true
reply "Opened $new_url to review.$link_note"
