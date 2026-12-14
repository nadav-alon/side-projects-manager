import { errorMessage } from "./error-message.ts";
import type { InvocationState } from "./invocation-state.ts";
import { pendingMergeSweep, pendingReadySweep, type MorningLoopPorts } from "./morning-run.ts";
import { announcementSweep } from "./announcement-sweep.ts";
import { triageSweep, type TriageSweepOutcome } from "./triage-sweep.ts";
import { grantSweep } from "./grant-sweep.ts";
import { foreignEditSweep, type ForeignEditSweepOutcome } from "./foreign-edit-sweep.ts";
import { recordedDiscoverySweep } from "./recorded-discovery-sweep.ts";
import { packageBumpSweep, type PackageBumpOutcome } from "./package-bump-sweep.ts";
import { conflictSweep, type ConflictSweepOutcome } from "./conflict-sweep.ts";
import { specReviewSweep, type SpecReviewSweepOutcome } from "./spec-review-sweep.ts";
import type { SelectionPorts } from "./selection.ts";
import { ticketReference, type PullRequestUrl, type RegisteredProject, type RepoSlug } from "./ports/index.ts";
import type { OpenIssues } from "./ports/issue-tracker.ts";
import type { SettledMerge, SettledReady } from "./iteration-outcome.ts";
import {
  conflictSweepReport,
  failingWorkflowsReport,
  packageBumpSweepReport,
  settledMergesReport,
  settledReadiesReport,
  specReviewSweepReport,
  triageSweepReport,
  unscopedProjectsReport,
  uniformSyncSweepReport,
  type ProjectFailingWorkflow,
  type SweepReport,
} from "./summary.ts";
import { uxScriptSweep } from "./ux-script-sweep.ts";
import { uniformSyncSweep, type UniformSyncSweepOutcome } from "./uniform-sync-sweep.ts";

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

/** One loop-turn sweep, started: what it does at each turn, and what it has to say once they are done. */
export interface LoopTurnRun {
  turn(): Promise<void>;
  /** What every turn so far settled, as the summary reads it. */
  report(): SweepReport;
}

/**
 * What one loop-turn sweep hands to the ones after it, never to the summary:
 * the merges the ready sweep settles are the merge sweep's to report.
 */
export interface LoopTurnHandOff {
  settledMerges: SettledMerge[];
}

/**
 * A sweep that runs once per turn of the loop, ahead of selection. It is
 * started once per invocation, which is where it takes what it needs of the
 * state as it then stands; the run it returns does one turn and, when asked,
 * reports what the turns settled.
 */
export interface LoopTurnSweep {
  readonly name: string;
  readonly runs: "each loop turn";
  start(context: SweepContext, handOff: LoopTurnHandOff): LoopTurnRun;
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

/** What one selection-scan sweep's run did to the scan itself, apart from what it reports. */
export interface ScanRunResult {
  /** The run changed what the tracker lists open, so the scan must read the project's listing again. */
  listingChanged?: boolean;
}

/**
 * One scan sweep, started: what it does at each scan of each project, and what
 * it has to say once they are done. It keeps what every run found, so the
 * report is the whole invocation's, never one scan's.
 */
export interface ScanSweepRun {
  run(context: ScanContext): Promise<ScanRunResult>;
  report(): SweepReport;
}

/**
 * A sweep that runs at each selection scan, once per non-paused project, ahead
 * of selecting from it. It is started once per invocation, which is where it
 * takes up what it will gather across the scans.
 */
export interface ScanSweep {
  readonly name: string;
  readonly runs: "each selection scan";
  start(): ScanSweepRun;
}

/** Any kind of sweep: what the one list holds. */
export type Sweep = InvocationSweep | LoopTurnSweep | ScanSweep;

/**
 * The invocation's sweeps, in the order they run: those that run once per
 * invocation all ahead of the first iteration, those that run at each loop turn
 * once per turn ahead of selection (started by `startLoopTurnSweeps`), those
 * that run at each selection scan at every scan, in this order, per project. A
 * sweep that adds nothing to the summary is one entry here; one that does says
 * what it has to as a report: returned by a once-per-invocation sweep, and
 * read from the run of a loop-turn or scan sweep.
 */
export const SWEEPS: readonly Sweep[] = [
  {
    // A registered project's uniform files are either stale or they are not,
    // regardless of which ticket, if any, this invocation goes on to select.
    name: "uniform sync sweep",
    runs: "once per invocation",
    run: async ({ ports }) => uniformSyncSweepReport(await uniformSyncSweepAll(ports)),
  },
  {
    name: "package bump sweep",
    runs: "once per invocation",
    run: async ({ ports }) => packageBumpSweepReport(await packageBumpSweepAll(ports)),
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
    run: async ({ ports }) => failingWorkflowsReport(await failingWorkflowsAll(ports)),
  },
  {
    name: "unscoped projects",
    runs: "once per invocation",
    run: async ({ ports }) => unscopedProjectsReport(await unscopedProjectsAll(ports)),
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
    // The same footing: which closed tickets lack an announcement says nothing
    // about which ticket is selected next.
    name: "announcement sweep",
    runs: "once per invocation",
    run: async ({ ports, state }) => {
      await announcementSweepAll(ports, state);
      return {};
    },
  },
  {
    // The same footing: whether a ticket's triage is forced says nothing about
    // which ticket is selected next, and what it readies is for a later invocation.
    name: "triage sweep",
    runs: "once per invocation",
    run: async ({ ports, state }) => triageSweepReport(await triageSweepAll(ports, state)),
  },
  {
    // Ahead of the pending-merge sweep: it settles, into the hand-off's
    // `settledMerges` the two share, the pending merges tied to the pull
    // requests it readies, so the merge sweep acts on them already settled.
    name: "pending ready sweep",
    runs: "each loop turn",
    start: ({ ports, state }, handOff) => {
      const settledReadies: SettledReady[] = [];
      return {
        turn: pendingReadySweep(ports, state, settledReadies, handOff),
        report: () => settledReadiesReport(settledReadies),
      };
    },
  },
  {
    name: "pending merge sweep",
    runs: "each loop turn",
    start: ({ ports, state }, handOff) => ({
      turn: pendingMergeSweep(ports, state, handOff.settledMerges),
      report: () => settledMergesReport(handOff.settledMerges),
    }),
  },
  {
    // Must run before selection, and before any scan sweep that reads the
    // listing for eligibility: a ticket handed back here is no longer
    // eligible, so the scan reads the listing again and selects without it.
    name: "foreign edit sweep",
    runs: "each selection scan",
    start: () => {
      const outcomes: ForeignEditSweepOutcome[] = [];
      const cleared = new Set<string>();
      return {
        run: async ({ ports, project, open }) => {
          const swept = await foreignEditSweep(ports.tracker, project.repo, open, cleared);
          outcomes.push(swept);
          return { listingChanged: swept.handedBack.length > 0 };
        },
        report: () => {
          const waiting = outcomes.flatMap(({ handedBack }) =>
            handedBack.map(
              ({ ticket }) => `- ${ticketReference(ticket)} handed back: edited by another account after ready-for-agent`,
            ),
          );
          return waiting.length === 0 ? {} : { waiting };
        },
      };
    },
  },
  {
    // Before selection, over the listing the scan read: a pull request it
    // labels or unlabels is a fact about the repo, not about the ticket this
    // scan goes on to select.
    name: "conflict sweep",
    runs: "each selection scan",
    start: () => {
      const outcomes: ConflictSweepOutcome[] = [];
      return {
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
          outcomes.push(swept);
          return {};
        },
        report: () => conflictSweepReport(outcomes),
      };
    },
  },
  {
    // After the conflict sweep and over the same listing: a supertask this
    // opens a spec review for is born selectable this very scan, which the
    // scan arranges by reading the listing again when this reports it changed.
    name: "spec review sweep",
    runs: "each selection scan",
    start: () => {
      const outcomes: SpecReviewSweepOutcome[] = [];
      return {
        run: async ({ ports, project, open }) => {
          const swept = await specReviewSweep(ports, project.repo, open);
          outcomes.push(swept);
          return { listingChanged: swept.opened.length > 0 };
        },
        report: () => specReviewSweepReport(outcomes),
      };
    },
  },
];

/**
 * Runs every once-per-invocation sweep in order, collecting each report into
 * `into` as it arrives, so a sweep that throws still leaves the reports of
 * those before it.
 */
export async function runSweeps(
  sweeps: readonly Sweep[],
  context: SweepContext,
  into: SweepReport[],
): Promise<void> {
  for (const sweep of sweeps) {
    if (sweep.runs !== "once per invocation") {
      continue;
    }
    into.push(await sweep.run(context));
  }
}

/** The loop-turn sweeps, started: one turn's run of all of them, and what they report. */
export interface LoopTurns {
  /** Runs one turn: each sweep's, in list order. */
  next(): Promise<void>;
  /** Each sweep's report, in list order. */
  reports(): SweepReport[];
}

/** Starts every loop-turn sweep, in list order. */
export function startLoopTurnSweeps(sweeps: readonly Sweep[], context: SweepContext): LoopTurns {
  const handOff: LoopTurnHandOff = { settledMerges: [] };
  const runs: LoopTurnRun[] = [];
  for (const sweep of sweeps) {
    if (sweep.runs === "each loop turn") {
      runs.push(sweep.start(context, handOff));
    }
  }
  return {
    next: async () => {
      for (const run of runs) {
        await run.turn();
      }
    },
    reports: () => runs.map((run) => run.report()),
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
 * The non-paused registered projects whose registry entry names no project
 * credential, in registry order: the ones whose runs still carry the
 * developer's account-wide one.
 */
async function unscopedProjectsAll(ports: MorningLoopPorts): Promise<RepoSlug[]> {
  const registry = await ports.store.loadRegistry();
  return registry
    .filter((project) => !project.paused && project.credential === undefined)
    .map((project) => project.repo);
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
 * An announcement sweep of every non-paused registered project, the manager's
 * own included. A sweep that could not finish is warned about and never stops
 * the next project's.
 */
async function announcementSweepAll(ports: MorningLoopPorts, state: InvocationState): Promise<void> {
  for (const project of await ports.store.loadRegistry()) {
    if (project.paused) {
      continue;
    }
    const { error } = await announcementSweep(ports, state, project.repo);
    if (error !== undefined) {
      console.warn(`Could not finish the announcement sweep of ${project.repo}: ${error}`);
    }
  }
}

/**
 * A triage sweep of every non-paused registered project, the manager's own
 * included: paused means never considered. A sweep that could not finish is
 * warned about and never stops the next project's.
 */
async function triageSweepAll(ports: MorningLoopPorts, state: InvocationState): Promise<TriageSweepOutcome[]> {
  const outcomes: TriageSweepOutcome[] = [];
  for (const project of await ports.store.loadRegistry()) {
    if (project.paused) {
      continue;
    }
    const outcome = await triageSweep(ports, state, project.repo);
    if (outcome.error !== undefined) {
      console.warn(`Could not finish the triage sweep of ${project.repo}: ${outcome.error}`);
    }
    outcomes.push(outcome);
  }
  return outcomes;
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

