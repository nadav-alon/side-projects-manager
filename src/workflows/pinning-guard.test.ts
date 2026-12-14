import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { CI_WORKFLOW, PAGES_WORKFLOW } from "../adapters/directory-harness.ts";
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
      {
        workflow: "example.yml",
        job: "demo",
        reason: PINNING_GUARD_REASONS.noPermissions,
      },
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

  it("fails a quoted revision pin with no version comment", () => {
    assert.equal(pinningGuardFailures(workflow(`- uses: "actions/checkout@${SHA}"`)).length, 1);
    assert.deepEqual(pinningGuardFailures(workflow(`- uses: "actions/checkout@${SHA}" # v5.1.0`)), []);
  });

  it("reads a flow-style step the same way", () => {
    const reasons = (step: string) => pinningGuardFailures(workflow(step)).map((failure) => failure.reason);
    assert.deepEqual(reasons("- {uses: actions/checkout@v5}"), [PINNING_GUARD_REASONS.unpinnedAction]);
    assert.deepEqual(reasons(`- {uses: actions/checkout@${SHA}}`), [PINNING_GUARD_REASONS.noVersionComment]);
  });

  it("ignores a uses: line inside a run script", () => {
    const step = `- run: |\n          echo\n          uses: actions/checkout@${SHA}`;
    assert.deepEqual(pinningGuardFailures(workflow(step)), []);
  });

  it("accepts a docker action pinned by digest and fails one pinned by tag", () => {
    const digest = `docker://alpine:3.20@sha256:${"b".repeat(64)}`;
    assert.deepEqual(pinningGuardFailures(workflow(`- uses: ${digest}`)), []);
    assert.deepEqual(
      pinningGuardFailures(workflow("- uses: docker://alpine:3.20")).map((failure) => failure.reason),
      [PINNING_GUARD_REASONS.unpinnedAction],
    );
  });

  it("holds the CI and Pages workflows a scaffolded project starts with to both rules", () => {
    for (const [name, content] of [
      [".github/workflows/ci.yml", CI_WORKFLOW],
      [".github/workflows/pages.yml", PAGES_WORKFLOW],
    ] as const) {
      assert.deepEqual(pinningGuardFailures({ path: name, content }), []);
    }
  });

  it("holds every one of this repo's own workflows to both rules", async () => {
    const sources = await repoWorkflowSources(REPO_CHECKOUT);

    assert.ok(sources.length > 0);
    assert.deepEqual(sources.flatMap(pinningGuardFailures), []);
  });
});
