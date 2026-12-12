#!/usr/bin/env node
import type { AddressInfo } from "node:net";

import { documentStore } from "../adapters/document-store.ts";
import { fileHalt } from "../adapters/file-halt.ts";
import { ghIssueTracker } from "../adapters/gh-issue-tracker.ts";
import { githubRepoHost } from "../adapters/github-repo-host.ts";
import { MANAGER_HOME } from "../adapters/manager-home.ts";
import { systemClock } from "../adapters/system-clock.ts";
import { readUsageSnapshot } from "../adapters/usage-snapshot.ts";
import { boardServer } from "../board-server.ts";
import { errorMessage } from "../error-message.ts";

/** The loopback address the board binds to: reachable from this machine alone. */
const HOST = "127.0.0.1";

/** The port the board serves on when `BOARD_PORT` is unset: fixed, so the loop pane's link (`BOARD_PORT` in `mods/loop-pane/hooks/register.tsx`) reaches it. */
const DEFAULT_PORT = 4646;

/** `BOARD_PORT` as a port number: 0 to 65535, whole; unset is {@link DEFAULT_PORT}, and 0 a free port. */
function portFrom(text: string | undefined): number | undefined {
  if (text === undefined || text === "") {
    return DEFAULT_PORT;
  }
  const port = Number(text);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined;
}

/**
 * Serves the board on localhost until stopped, and prints its URL. `BOARD_PORT`
 * names the port; unset, it is {@link DEFAULT_PORT}, and 0 lets the system pick a free one.
 */
function main(): void {
  const port = portFrom(process.env.BOARD_PORT);
  if (port === undefined) {
    console.error(`board failed: BOARD_PORT must be a whole number from 0 to 65535, not "${process.env.BOARD_PORT}".`);
    process.exitCode = 1;
    return;
  }
  const server = boardServer({
    store: documentStore(),
    tracker: ghIssueTracker(),
    repoHost: githubRepoHost(),
    halt: fileHalt(),
    now: () => systemClock.now(),
    usage: () => readUsageSnapshot(MANAGER_HOME),
  });
  server.on("error", (error) => {
    console.error(`board failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    console.log(`Board: http://${HOST}:${(server.address() as AddressInfo).port}/`);
  });
}

main();
