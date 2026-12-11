#!/usr/bin/env node
import { documentStore } from "../adapters/document-store.ts";
import { ghIssueTracker } from "../adapters/gh-issue-tracker.ts";
import { githubRepoHost } from "../adapters/github-repo-host.ts";
import { errorMessage } from "../error-message.ts";
import { gatherStandup } from "../standup.ts";

/**
 * Prints what every registered project waits on the developer for, as one JSON
 * document on stdout and nothing else. Unlike `status`, it reaches the network.
 */
async function main(): Promise<void> {
  const projects = await documentStore().loadRegistry();
  const standup = await gatherStandup({ tracker: ghIssueTracker(), repoHost: githubRepoHost() }, projects, new Date());
  console.log(JSON.stringify(standup, null, 2));
}

main().catch((error: unknown) => {
  console.error(`standup failed: ${errorMessage(error)}`);
  process.exitCode = 1;
});
