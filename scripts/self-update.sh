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
# After a pull that succeeds it rebuilds the sandbox image when the image no longer matches the
# checkout (its Dockerfile or a baked-in skill changed), so the invocation never runs a ticket on a
# stale one and a rebuild costs it no firing time. The check runs on every such firing, so a failed
# or interrupted rebuild is retried on the next; it is a digest and a docker inspect, and prints
# nothing when the image is current. A failed rebuild goes through the same failure file, so the
# summary announces it once, and that file and its announced mark stay until the image is current
# again, so a failure no loop has read yet is never deleted unseen. SIDE_PROJECTS_MANAGER_IMAGE_CHECK
# and SIDE_PROJECTS_MANAGER_IMAGE_BUILD replace the check (prints a warning when stale) and the build
# commands; they exist for the tests.
#
# Before the pull it rotates trigger.log, so the log stays bounded with the cron line unchanged: the
# line redirects by name and this step runs first on every firing. It leaves the log alone while an
# invocation holds invocation.lease: that run keeps its descriptor on the file, so renaming it would
# send the rest of its output into trigger.log.1.
#
# SIDE_PROJECTS_MANAGER_LOG_MAX_BYTES (default 1048576) sets the size past which the log rotates; it
# exists for the tests, and a developer may set it in the env file the cron line sources.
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
    local size i lease_pid
    [ -f "$log" ] || return 0
    size="$(wc -c <"$log")" || return 0
    [ "$size" -gt "$max_bytes" ] || return 0
    lease_pid="$(cat "$home/invocation.lease" 2>/dev/null)" || lease_pid=""
    if [[ "$lease_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$lease_pid" 2>/dev/null; then return 0; fi
    for ((i = keep - 1; i >= 1; i--)); do
      [ ! -e "$log.$i" ] || mv -f "$log.$i" "$log.$((i + 1))"
    done
    mv -f "$log" "$log.1"
    exec >>"$log" 2>&1
  }
  rotate_log

  # Rebuilds the image when the checkout no longer matches it, and clears the failure files only once
  # the image is current. The check's stdout is the stale-image warning text (empty when current), not
  # a flag; its stderr reaches trigger.log, and a check that crashes changes nothing, so a missing
  # node or a broken script is not mistaken for a current image.
  rebuild_stale_image() {
    local check="${SIDE_PROJECTS_MANAGER_IMAGE_CHECK:-node scripts/check-sandbox-image.ts}"
    local build="${SIDE_PROJECTS_MANAGER_IMAGE_BUILD:-npm run sandbox:build}"
    local stale output
    stale="$(cd "$repo_dir" && bash -c "$check")" || return 0
    if [ -n "$stale" ]; then
      if ! output="$(cd "$repo_dir" && bash -c "$build" 2>&1)"; then
        printf '%s\n' "$output" >&2
        [ -e "$announced" ] || printf 'The sandbox image rebuild failed:\n%s\n' "$(printf '%s\n' "$output" | tail -n 20)" >"$failure"
        return 0
      fi
    fi
    rm -f "$failure" "$announced"
  }

  if reason="$(git -C "$repo_dir" pull --ff-only -q 2>&1)"; then
    rebuild_stale_image
  else
    [ -n "$reason" ] || reason="git exited non-zero with no message"
    printf '%s\n' "$reason" >&2
    [ -e "$announced" ] || printf '%s\n' "$reason" >"$failure"
  fi
  exit 0
}
