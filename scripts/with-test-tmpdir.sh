#!/usr/bin/env bash
# Runs a command with TMPDIR pointing at a directory made for this invocation alone, and removes
# that directory when the command ends, whether it passes or fails. Anything the command makes
# through os.tmpdir() lands inside it, so the invocation leaves nothing in the host's /tmp, and
# concurrent invocations each get their own.
#
# On INT, TERM or HUP the directory is removed too, but bash defers the trap until the foreground
# command exits: a signal sent to this script alone lets the command run to completion first.
# Ctrl-C reaches the whole process group, so the command is interrupted as well.
set -u

[ $# -gt 0 ] || { echo "usage: with-test-tmpdir.sh command [args...]" >&2; exit 2; }

test_tmp="$(mktemp -d)" || exit 1

cleanup() { rm -rf "$test_tmp"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

TMPDIR="$test_tmp" "$@"
