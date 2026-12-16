#!/usr/bin/env bash
# Runs a command with TMPDIR pointing at a directory made for this run alone, and removes that
# directory when the command ends, whether it passes, fails or is interrupted. Anything the command
# makes through os.tmpdir() lands inside it, so a run leaves nothing in the host's /tmp, and
# concurrent runs each get their own.
set -u

run_tmp="$(mktemp -d)" || exit 1

cleanup() { rm -rf "$run_tmp"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

TMPDIR="$run_tmp" "$@"
