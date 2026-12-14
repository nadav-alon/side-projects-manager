import { isMap, isScalar, isSeq, parseDocument } from "yaml";

import type { WorkflowSource } from "./checkout-guard.ts";

/** The one-source-of-truth wording for each way a workflow can break the rules below. */
export const PINNING_GUARD_REASONS = {
  noPermissions: "declares no permissions: block, at the workflow or on the job",
  unpinnedAction: "references an action by something other than a full commit revision",
  noVersionComment: "pins an action to a revision without the version in a trailing comment",
} as const;

/** A workflow that breaks one of the rules below; `job` and `uses` name where, when it is narrower than the file. */
export interface PinningGuardFailure {
  workflow: string;
  job?: string;
  uses?: string;
  reason: (typeof PINNING_GUARD_REASONS)[keyof typeof PINNING_GUARD_REASONS];
}

const FULL_REVISION = /^[^@\s]+@[0-9a-f]{40}$/;
/** A container action pinned by digest: the digest is the revision, and the tag before it is the version. */
const DOCKER_DIGEST = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
/** ` v5.1.0` — a version, however many parts it has, once the `#` is stripped. */
const VERSION_COMMENT = /^\s*v?\d+(\.\d+)*\b/;

/** A local action (`./path`) is in the same revision as the workflow and needs no pin. */
function isLocal(uses: string): boolean {
  return uses.startsWith("./");
}

/** The `uses` scalar of a job or step mapping, quoted or not, block or flow style. */
function usesOf(owner: unknown): { value: string; comment: string | undefined } | undefined {
  if (!isMap(owner)) {
    return undefined;
  }
  const node = owner.get("uses", true);
  if (!isScalar(node) || typeof node.value !== "string") {
    return undefined;
  }
  return { value: node.value, comment: node.comment ?? undefined };
}

/**
 * Two rules over one workflow file, decided in one walk of its YAML: every job
 * is covered by a `permissions:` block (the workflow's own, or the job's), and
 * every `uses:` names a full 40-hex revision with the version in a trailing
 * comment. A docker action pinned by `@sha256:` digest is accepted as is.
 */
export function pinningGuardFailures(source: WorkflowSource): PinningGuardFailure[] {
  const document = parseDocument(source.content);
  const failures: PinningGuardFailure[] = [];
  const jobs = document.get("jobs", true);
  if (!isMap(jobs)) {
    return failures;
  }
  const workflowHasPermissions = document.has("permissions");

  for (const pair of jobs.items) {
    const jobId = String(isScalar(pair.key) ? pair.key.value : pair.key);
    const job = pair.value;
    if (!isMap(job)) {
      continue;
    }
    if (!workflowHasPermissions && !job.has("permissions")) {
      failures.push({
        workflow: source.path,
        job: jobId,
        reason: PINNING_GUARD_REASONS.noPermissions,
      });
    }
    const steps = job.get("steps", true);
    for (const owner of [job, ...(isSeq(steps) ? steps.items : [])]) {
      const uses = usesOf(owner);
      if (uses === undefined || isLocal(uses.value) || DOCKER_DIGEST.test(uses.value)) {
        continue;
      }
      if (!FULL_REVISION.test(uses.value)) {
        failures.push({
          workflow: source.path,
          job: jobId,
          uses: uses.value,
          reason: PINNING_GUARD_REASONS.unpinnedAction,
        });
      } else if (uses.comment === undefined || !VERSION_COMMENT.test(uses.comment)) {
        failures.push({
          workflow: source.path,
          uses: uses.value,
          reason: PINNING_GUARD_REASONS.noVersionComment,
        });
      }
    }
  }

  return failures;
}
