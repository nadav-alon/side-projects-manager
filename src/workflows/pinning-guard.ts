import { parse as parseYaml } from "yaml";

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

interface WorkflowDocument {
  permissions?: unknown;
  jobs?: Record<string, { permissions?: unknown; uses?: string; steps?: { uses?: string }[] }>;
}

const FULL_REVISION = /^[^@\s]+@[0-9a-f]{40}$/;
const USES_LINE = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/;
/** `# v5.1.0` — a version, however many parts it has. */
const VERSION_COMMENT = /^\s*#\s*v?\d+(\.\d+)*\b/;

/** A local action (`./path`) is in the same revision as the workflow and needs no pin. */
function isLocal(uses: string): boolean {
  return uses.startsWith("./");
}

/**
 * Two rules over one workflow file: every job is covered by a `permissions:`
 * block (the workflow's own, or the job's), and every `uses:` names a full
 * 40-hex revision with the version in a trailing comment.
 */
export function pinningGuardFailures(source: WorkflowSource): PinningGuardFailure[] {
  const document = parseYaml(source.content) as WorkflowDocument | null;
  const failures: PinningGuardFailure[] = [];

  for (const [jobId, job] of Object.entries(document?.jobs ?? {})) {
    if (document?.permissions === undefined && job.permissions === undefined) {
      failures.push({
        workflow: source.path,
        job: jobId,
        reason: PINNING_GUARD_REASONS.noPermissions,
      });
    }
    for (const uses of [job.uses, ...(job.steps ?? []).map((step) => step.uses)]) {
      if (uses !== undefined && !isLocal(uses) && !FULL_REVISION.test(uses)) {
        failures.push({
          workflow: source.path,
          job: jobId,
          uses,
          reason: PINNING_GUARD_REASONS.unpinnedAction,
        });
      }
    }
  }

  for (const line of source.content.split("\n")) {
    const match = USES_LINE.exec(line);
    if (match === null) {
      continue;
    }
    const [, uses = "", rest = ""] = match;
    if (FULL_REVISION.test(uses) && !VERSION_COMMENT.test(rest)) {
      failures.push({
        workflow: source.path,
        uses,
        reason: PINNING_GUARD_REASONS.noVersionComment,
      });
    }
  }

  return failures;
}
