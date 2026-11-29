#!/usr/bin/env bash
# The self-update step of the cron line scripts/install-triggers.sh registers:
# fast-forwards the checkout in $1, and leaves git's reason where the loop
# reads it when the pull fails, for the summary to name.
#
# The reason goes to self-update-failure.txt under the manager home, unless the
# loop already announced this failing streak (self-update-failure.announced),
# so a streak is told once rather than every 15 minutes. A pull that succeeds
# ends the streak and clears both files.
#
# Before the pull it rotates trigger.log, so the log stays bounded with the cron line unchanged: the
# line redirects by name and this step runs first on every firing.
#
# The body is one braced group ending in `exit`: the pull rewrites this very
# file, and bash must not read on past the group into the new contents.
{
  repo_dir="$1"
  home="${SIDE_PROJECTS_MANAGER_HOME:-$repo_dir}"
  failure="$home/self-update-failure.txt"
  announced="$home/self-update-failure.announced"
  log="$home/trigger.log"
  max_bytes="${SIDE_PROJECTS_MANAGER_LOG_MAX_BYTES:-1048576}"
  keep=3

  # Once trigger.log passes max_bytes it becomes trigger.log.1, the older ones shifting up to
  # trigger.log.$keep and the oldest dropped. The shell that started this firing holds the old file
  # open, so nothing already written is lost; this step's own output is pointed at the fresh file,
  # and the loop's redirection, opened afterwards by name, finds the fresh file too.
  rotate_log() {
    local size i
    [ -f "$log" ] || return 0
    size="$(wc -c <"$log")" || return 0
    [ "$size" -gt "$max_bytes" ] || return 0
    for ((i = keep - 1; i >= 1; i--)); do
      [ ! -e "$log.$i" ] || mv -f "$log.$i" "$log.$((i + 1))"
    done
    mv -f "$log" "$log.1"
    exec >>"$log" 2>&1
  }
  rotate_log

  if reason="$(git -C "$repo_dir" pull --ff-only -q 2>&1)"; then
    rm -f "$failure" "$announced"
  else
    [ -n "$reason" ] || reason="git exited non-zero with no message"
    printf '%s\n' "$reason" >&2
    [ -e "$announced" ] || printf '%s\n' "$reason" >"$failure"
  fi
  exit 0
}
