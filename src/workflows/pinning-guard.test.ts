import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { checkout } from "../ports/checkout.ts";
import { repoWorkflowSources, type WorkflowSource } from "./checkout-guard.ts";
import { PINNING_GUARD_REASONS, pinningGuardFailures } from "./pinning-guard.ts";

const REPO_CHECKOUT = checkout(path.join(import.meta.dirname, "..", ".."));
const SHA = "a".repeat(40);

function workflow(step: string, permissions = "permissions:\n  contents: read\n"): WorkflowSource {
  return {
    path: "example.yml",
    content: `name: Example\n${permissions}jobs:\n  demo:\n    runs-on: ubuntu-latest\n    steps:\n      ${step}\n`,
  };
}

describe("pinningGuardFailures", () => {
  it("passes a revision-pinned action with its version in a trailing comment", () => {
    assert.deepEqual(pinningGuardFailures(workflow(`- uses: actions/checkout@${SHA} # v5.1.0`)), []);
  });

  it("fails a tag-pinned action, naming the workflow, job and action", () => {
    assert.deepEqual(pinningGuardFailures(workflow("- uses: actions/checkout@v5")), [
      {
        workflow: "example.yml",
        job: "demo",
        uses: "actions/checkout@v5",
        reason: PINNING_GUARD_REASONS.unpinnedAction,
      },
    ]);
  });

  it("fails a revision pin with no version comment", () => {
    assert.deepEqual(pinningGuardFailures(workflow(`- uses: actions/checkout@${SHA}`)), [
      {
        workflow: "example.yml",
        uses: `actions/checkout@${SHA}`,
        reason: PINNING_GUARD_REASONS.noVersionComment,
      },
    ]);
  });

  it("fails a workflow with no permissions block", () => {
    assert.deepEqual(pinningGuardFailures(workflow("- run: npm test", "")), [
      { workflow: "example.yml", job: "demo", reason: PINNING_GUARD_REASONS.noPermissions },
    ]);
  });

  it("accepts a job's own permissions in place of the workflow's", () => {
    const source: WorkflowSource = {
      path: "example.yml",
      content:
        "name: Example\njobs:\n  demo:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - run: npm test\n",
    };
    assert.deepEqual(pinningGuardFailures(source), []);
  });

  it("holds every one of this repo's own workflows to both rules", async () => {
    const sources = await repoWorkflowSources(REPO_CHECKOUT);

    assert.ok(sources.length > 0);
    assert.deepEqual(sources.flatMap(pinningGuardFailures), []);
  });
});
