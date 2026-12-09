#!/usr/bin/env node
import type { AddressInfo } from "node:net";

import { documentStore } from "../adapters/document-store.ts";
import { ghIssueTracker } from "../adapters/gh-issue-tracker.ts";
import { githubRepoHost } from "../adapters/github-repo-host.ts";
import { systemClock } from "../adapters/system-clock.ts";
import { boardServer } from "../board-server.ts";
import { errorMessage } from "../error-message.ts";

/** The loopback address the board binds to: reachable from this machine alone. */
const HOST = "127.0.0.1";

/**
 * Serves the board on localhost until stopped, and prints its URL. `BOARD_PORT`
 * names the port; unset, the system picks a free one.
 */
function main(): void {
  const port = Number(process.env.BOARD_PORT ?? 0);
  const server = boardServer({
    store: documentStore(),
    tracker: ghIssueTracker(),
    repoHost: githubRepoHost(),
    now: () => systemClock.now(),
  });
  server.on("error", (error) => {
    console.error(`board failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    console.log(`Board: http://localhost:${(server.address() as AddressInfo).port}/`);
  });
}

main();
