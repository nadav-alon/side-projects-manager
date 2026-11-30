import { errorMessage } from "./error-message.ts";
import type { InvocationState } from "./invocation-state.ts";
import { pendingMergeSweep, pendingReadySweep, type MorningLoopPorts } from "./morning-run.ts";
import { grantSweep } from "./grant-sweep.ts";
import { recordedDiscoverySweep } from "./recorded-discovery-sweep.ts";
import { packageBumpSweep, type PackageBumpOutcome } from "./package-bump-sweep.ts";
import { conflictSweep } from "./conflict-sweep.ts";
import { specReviewSweep } from "./spec-review-sweep.ts";
import type { SelectionPorts } from "./selection.ts";
import type { PullRequestUrl, RegisteredProject } from "./ports/index.ts";
import type { OpenIssues } from "./ports/issue-tracker.ts";
import type { ProjectFailingWorkflow, SummaryFacts } from "./summary.ts";
import { uxScriptSweep } from "./ux-script-sweep.ts";
import { uniformSyncSweep, type UniformSyncSweepOutcome } from "./uniform-sync-sweep.ts";

/** What a sweep contributes to the summary's facts: nothing, or the fields it owns. */
export type SweepFacts = Pick<
  SummaryFacts,
  | "uniformSyncSweeps"
  | "packageBumpSweeps"
  | "failingWorkflows"
  | "conflictSweeps"
  | "specReviewSweeps"
  | "settledMerges"
  | "settledReadies"
>;
export type SweepReport = Partial<SweepFacts>;

/** Every field the sweeps own, whole: what a sweep did not report is none. */
export function sweepFacts(report: SweepReport): SweepFacts {
  return {
    uniformSyncSweeps: report.uniformSyncSweeps ?? [],
    packageBumpSweeps: report.packageBumpSweeps ?? [],
    failingWorkflows: report.failingWorkflows ?? [],
    conflictSweeps: report.conflictSweeps ?? [],
    specReviewSweeps: report.specReviewSweeps ?? [],
    settledMerges: report.settledMerges ?? [],
    settledReadies: report.settledReadies ?? [],
  };
}

/** What a sweep runs over: the invocation's ports and its live view of the state document. */
export interface SweepContext {
  ports: MorningLoopPorts;
  state: InvocationState;
}

/** A sweep an invocation runs once, ahead of its first iteration. */
export interface InvocationSweep {
  readonly name: string;
  readonly runs: "once per invocation";
  run(context: SweepContext): Promise<SweepReport>;
}

/**
 * A sweep that runs once per turn of the loop, ahead of selection. It is
 * started once per invocation, which is where it takes what it needs of the
 * state as it then stands; the function it returns is one turn's run. What it
 * settles it adds in place to the arrays of `into`, which it seeds.
 */
export interface LoopTurnSweep {
  readonly name: string;
  readonly runs: "each loop turn";
  start(context: SweepContext, into: SweepReport): () => Promise<void>;
}

/** What a selection-scan sweep runs over: one project's scan, and the invocation's selection ports. */
export interface ScanContext {
  ports: SelectionPorts;
  project: RegisteredProject;
  /** The project's open issues as this scan read them. */
  open: OpenIssues;
  /** Rebase posts no scan's listing has shown a ticket for yet; a sweep that posts one adds its url. */
  pendingRebasePosts: Set<PullRequestUrl>;
}

/**
 * A sweep that runs at each selection scan, once per non-paused project, ahead
 * of selecting from it. Its report is that one run's; the scans' reports are
 * concatenated, never overwritten, field by field. Only `conflictSweeps` and
 * `specReviewSweeps` are collected from a scan sweep's report (`scan` in
 * `selection.ts`, then `morning-run.ts`); a field a new scan sweep returns
 * beyond those is dropped until both copy it too.
 */
export interface ScanSweep {
  readonly name: string;
  readonly runs: "each selection scan";
  run(context: ScanContext): Promise<SweepReport>;
}

/** Any kind of sweep: what the one list holds. */
export type Sweep = InvocationSweep | LoopTurnSweep | ScanSweep;

/**
 * The invocation's sweeps, in the order they run: those that run once per
 * invocation all ahead of the first iteration, those that run at each loop turn
 * once per turn ahead of selection (started by `startLoopTurnSweeps`), those
 * that run at each selection scan at every scan, in this order, per project. A sweep that adds nothing to the summary is
 * one entry here; one that adds a fact also names its field in `SweepFacts`
 * and `sweepFacts`.
 */
export const SWEEPS: readonly Sweep[] = [
  {
    // A registered project's uniform files are either stale or they are not,
    // regardless of which ticket, if any, this invocation goes on to select.
    name: "uniform sync sweep",
    runs: "once per invocation",
    run: async ({ ports }) => ({ uniformSyncSweeps: await uniformSyncSweepAll(ports) }),
  },
  {
    name: "package bump sweep",
    runs: "once per invocation",
    run: async ({ ports }) => ({ packageBumpSweeps: await packageBumpSweepAll(ports) }),
  },
  {
    // Before selection, so the ticket it files is one this very invocation can pick.
    name: "ux-script sweep",
    runs: "once per invocation",
    run: async ({ ports }) => {
      await uxScriptSweepAll(ports);
      return {};
    },
  },
  {
    name: "failing workflows",
    runs: "once per invocation",
    run: async ({ ports }) => ({ failingWorkflows: await failingWorkflowsAll(ports) }),
  },
  {
    // Pruned on the same once-per-invocation footing: a closed ticket's grant
    // record says nothing about which ticket is selected next.
    name: "grant",
    runs: "once per invocation",
    run: async ({ ports, state }) => {
      await grantSweep(ports.tracker, state);
      return {};
    },
  },
  {
    // The same footing: whether a ticket still waits on the developer says
    // nothing about which ticket is selected next.
    name: "recorded discovery",
    runs: "once per invocation",
    run: async ({ ports }) => {
      await recordedDiscoverySweep(ports.tracker, ports.store);
      return {};
    },
  },
  {
    // Ahead of the pending-merge sweep: it settles, into the `settledMerges`
    // array the two share, the pending merges tied to the pull requests it
    // readies, so the merge sweep acts on them already settled.
    name: "pending ready sweep",
    runs: "each loop turn",
    start: ({ ports, state }, into) => {
      into.settledReadies ??= [];
      into.settledMerges ??= [];
      return pendingReadySweep(ports, state, into.settledReadies, into.settledMerges);
    },
  },
  {
    name: "pending merge sweep",
    runs: "each loop turn",
    start: ({ ports, state }, into) => {
      into.settledMerges ??= [];
      return pendingMergeSweep(ports, state, into.settledMerges);
    },
  },
  {
    // Before selection, over the listing the scan read: a pull request it
    // labels or unlabels is a fact about the repo, not about the ticket this
    // scan goes on to select.
    name: "conflict sweep",
    runs: "each selection scan",
    run: async ({ ports, project, open, pendingRebasePosts }) => {
      const swept = await conflictSweep(
        ports.repoHost,
        project.repo,
        project.turbo,
        open,
        pendingRebasePosts,
      );
      for (const change of swept.changes) {
        if (change.action === "commented") {
          pendingRebasePosts.add(change.pullRequest);
        }
      }
      return { conflictSweeps: [swept] };
    },
  },
  {
    // After the conflict sweep and over the same listing: a supertask this
    // opens a spec review for is born selectable this very scan, which the
    // scan arranges by reading the listing again when this reports one opened.
    name: "spec review sweep",
    runs: "each selection scan",
    run: async ({ ports, project, open }) => ({
      specReviewSweeps: [await specReviewSweep(ports, project.repo, open)],
    }),
  },
];

/**
 * Runs every sweep in order, merging each report into `into` as it arrives, so a
 * sweep that throws still leaves the facts of those before it.
 */
export async function runSweeps(
  sweeps: readonly Sweep[],
  context: SweepContext,
  into: SweepReport,
): Promise<void> {
  for (const sweep of sweeps) {
    if (sweep.runs !== "once per invocation") {
      continue;
    }
    Object.assign(into, await sweep.run(context));
  }
}

/**
 * Starts every loop-turn sweep, in list order. The function returned runs one
 * turn: each of them, in that order.
 */
export function startLoopTurnSweeps(
  sweeps: readonly Sweep[],
  context: SweepContext,
  into: SweepReport,
): () => Promise<void> {
  const turns: (() => Promise<void>)[] = [];
  for (const sweep of sweeps) {
    if (sweep.runs === "each loop turn") {
      turns.push(sweep.start(context, into));
    }
  }
  return async () => {
    for (const turn of turns) {
      await turn();
    }
  };
}

/**
 * The failing workflows of every non-paused registered project, in registry
 * order. A project whose workflows could not be read is warned about and
 * contributes none: a host that will not answer is not a failing workflow.
 */
async function failingWorkflowsAll(ports: MorningLoopPorts): Promise<ProjectFailingWorkflow[]> {
  const failing: ProjectFailingWorkflow[] = [];
  for (const project of await ports.store.loadRegistry()) {
    if (project.paused) {
      continue;
    }
    try {
      for (const workflow of await ports.repoHost.listFailingWorkflows(project.repo)) {
        failing.push({ repo: project.repo, ...workflow });
      }
    } catch (error: unknown) {
      console.warn(`Could not read ${project.repo}'s workflow runs: ${errorMessage(error)}`);
    }
  }
  return failing;
}

/**
 * A ux-script sweep of every non-paused `ui: true` project: one whose default
 * branch has no `ux` script is asked for one, once. A refusal is warned
 * about and the next project swept, as a failing-workflow read's is.
 */
async function uxScriptSweepAll(ports: MorningLoopPorts): Promise<void> {
  for (const project of await ports.store.loadRegistry()) {
    if (project.paused || project.ui !== true) {
      continue;
    }
    const { result } = await uxScriptSweep(ports, project.repo);
    if (result.kind === "refused") {
      console.warn(`Could not sweep ${project.repo} for a ux script: ${result.error}`);
    }
  }
}

/**
 * A uniform sync sweep of every non-paused, non-manager registered project —
 * paused the same reason a conflict sweep never sweeps a paused project
 * either: paused means never considered. The manager's own project is
 * excluded because its uniform files are the source, not a copy to bring
 * back in step.
 */
async function uniformSyncSweepAll(
  ports: MorningLoopPorts,
): Promise<UniformSyncSweepOutcome[]> {
  const outcomes: UniformSyncSweepOutcome[] = [];
  for (const project of await ports.store.loadRegistry()) {
    if (project.paused || project.manager === true) {
      continue;
    }
    outcomes.push(
      await uniformSyncSweep(
        ports,
        project.repo,
        project.turbo ? { clock: ports.clock } : undefined,
      ),
    );
  }
  return outcomes;
}

/**
 * A package bump sweep over every non-paused registered project, the manager's
 * own included: paused means never considered, as for every other sweep, and
 * the manager's own repo may pin a registered package like any other.
 */
async function packageBumpSweepAll(ports: MorningLoopPorts): Promise<PackageBumpOutcome[]> {
  const projects = (await ports.store.loadRegistry())
    .filter((project) => !project.paused)
    .map((project) => project.repo);
  return packageBumpSweep(ports, projects);
}

