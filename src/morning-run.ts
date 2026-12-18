import type {
  ApplyReviewAnswers,
  ApplyReviewGaveUp,
  Announcement,
  ApplyReviewTicket,
  Branch,
  Checkout,
  ChecksStatus,
  CommitSha,
  Clock,
  Day,
  DiscoveredTicketSummary,
  Discovery,
  Harness,
  IssueTracker,
  IterationLimit,
  ModelRefusal,
  OnRunProgress,
  OnRunStarted,
  OpenInvocation,
  Progress,
  IssueNumber,
  PullRequestLabel,
  GrantRecord,
  PullRequestState,
  PullRequestTicket,
  PullRequestUrl,
  RebaseFinished,
  RebaseGaveUp,
  RebaseTicket,
  RegisteredProject,
  RepoHost,
  RepoSlug,
  ReviewFinished,
  ReviewGaveUp,
  ReviewOutcome,
  ReviewTicket,
  RunBudgetExhausted,
  RunFinished,
  RunGaveUp,
  RunLimitRefused,
  RunModelRefused,
  RunOutcome,
  RunSandboxFailed,
  ProjectCredential,
  RunStarted,
  Salvaged,
  Sandbox,
  SpecReviewTicket,
  UxReviewTicket,
  DesignReviewTicket,
  Store,
  Ticket,
  TokenCount,
  TranscriptPath,
  GrantConsent,
  UniformFilesReverted,
  UsageLedger,
  Usd,
} from "./ports/index.ts";
import { fileReviewFindings } from "./review-filing.ts";
import {
  announcementComment,
  type AnnouncementJudge,
  type TriageJudge,
  LIVE_WRITE_LABEL,
  PENDING_MERGE_LIMIT,
  PENDING_READY_LIMIT,
  hasPendingReady,
  APPLIED_REVIEW_LABEL,
  APPLY_REVIEW_COMMENT,
  APPLY_REVIEW_RETRIED,
  CHECKS_HANDED_BACK,
  applyReviewTitle,
  MergeabilityUnknown,
  READY_FOR_HUMAN_PULL_REQUEST_LABEL,
  REVIEWED_LABEL,
  hasAnnouncedOn,
  isApplyReviewTicket,
  isBlocked,
  isRebaseTicket,
  isReviewTicket,
  isSpecReviewTicket,
  isUxReviewTicket,
  isDesignReviewTicket,
  localDay,
  notify,
  parentTicketIn,
  pullRequestNumber,
  pullRequestRepo,
  sameRepo,
  runSpanFor,
  declaredSize,
  ticketKind,
  ticketKey,
  grantsFor,
  TURBOABLE_LABEL,
  ticketReference,
  grantRecordTrailer,
  type MergeTrailer,
  tokenCount,
  type EffortLevel,
  type ModelName,
  uniformFilesAmong,
} from "./ports/index.ts";
import type { ImageTag } from "./ports/image-tag.ts";
import type { ReadOnlyMount } from "./ports/read-only-mount.ts";
import {
  invocationBudgetGate,
  spendCeilingForTicket,
} from "./budget-gate.ts";
import {
  invocationSelection,
  type ProjectOutcome,
  type Selection,
} from "./selection.ts";
import { salvageRecords, type Salvages } from "./salvages.ts";
import {
  modelRefused,
  resolveModel,
  type ResolvedModel,
} from "./model-resolution.ts";
import { unusableSizeLabel } from "./size-resolution.ts";
import {
  invocationState,
  invocationStateRest,
  type CurrentInvocation,
  type FreedWorkedTicket,
  type InvocationState,
} from "./invocation-state.ts";
import {
  appliedReviewComment,
  pullRequestResolvedComment,
  rebasedComment,
} from "./close-comment.ts";
import {
  discardBranch,
  handBack,
  type Discard,
  type HandBackRecord,
  type WorkedBranch,
} from "./hand-back.ts";
import {
  hasBlockingDiscovery,
  opensBlockingTicket,
  priorDiscoveriesFor,
  routeRunDiscoveries,
  type DiscoveryReport,
  type RoutedDiscoveries,
} from "./discovery-routing.ts";
import { errorMessage } from "./error-message.ts";
import { failureReason } from "./failure-reason.ts";
import {
  budgetExhaustedReviewOutcome,
  budgetExhaustedRunOutcome,
  cutOffOf,
  cutOffReviewOutcome,
  cutOffRunOutcome,
  failureOf,
  type AheadOfGateFailure,
  type AppliedReview,
  type ChecksRetry,
  type BlockedOnExisting,
  type BudgetExhausted,
  type CutOff,
  type CutOffRun,
  type DiscoveryBlocked,
  type DiscoveryBlockedCutOff,
  type Failed,
  type Finished,
  type GaveUp,
  type HandoverFailed,
  type HandoverReach,
  type Iteration,
  type IterationOutcome,
  type LimitRefused,
  type MergeGate,
  type SettledMerge,
  type SettledReady,
  type ReadyHold,
  type NotCommented,
  type NotLabelled,
  type NotReadied,
  type NotRetried,
  retryQueued,
  type ProviderFailed,
  type PullRequestResolved,
  type Rebased,
  type Reviewed,
  type SpecReviewed,
  type UxReviewed,
  type DesignReviewed,
  type UniformFilesTouched,
  type UnsettledMergeability,
} from "./iteration-outcome.ts";
import {
  composeInvocationReport,
  discoveryReportOf,
  type InvocationReport,
  type InvocationStandDown,
  type SummaryFacts,
  type SummaryTracker,
  type SweepReport,
} from "./summary.ts";
import { postFailingCheckThreads } from "./failing-check-threads.ts";
import { settledChecks } from "./settled-checks.ts";
import { SWEEPS, runSweeps, startLoopTurnSweeps, type LoopTurnHandOff, type LoopTurns } from "./sweeps.ts";
import { SANDBOX_DIRECTORY } from "./sandbox-directory.ts";

/**
 * The nine outside-world dependencies of the loop. Everything it knows about
 * GitHub, containers, session logs, the filesystem and the wall clock arrives
 * through these — `progress` alone carries nothing back: the loop only ever
 * writes through it, and reads nothing.
 */
export interface MorningLoopPorts {
  tracker: IssueTracker & SummaryTracker;
  repoHost: RepoHost;
  sandbox: Sandbox;
  ledger: UsageLedger;
  clock: Clock;
  store: Store;
  harness: Harness;
  judge: AnnouncementJudge;
  triageJudge: TriageJudge;
  progress: Progress;
}

/**
 * What every run, review or spec review needs of the invocation's own state:
 * recording a run's cost, the run itself in progress, and its own run span —
 * plus every span recorded so far, live, which only an apply-review run's
 * merge gate reads.
 */
type RunRecording = Pick<
  InvocationState,
  | "recordRunCost"
  | "recordRunStarted"
  | "recordRunProgress"
  | "recordRunEnded"
  | "recordRunSpanStarted"
  | "recordRunSpanEnded"
  | "runSpans"
  | "grants"
  | "consumeGrant"
  | "deferMerge"
  | "deferReady"
>;

/**
 * `cutOff`'s own reason, as the stand-down it triggers on `ticket` — the same
 * stand-down whether `cutOff` came from a plain limit refusal or provider
 * failure, or from a discovery-blocked iteration that also carried one.
 * `handedBack` is `iteration`'s own, so the wording can say what became of
 * the ticket named.
 */
function cutOffStandDown(
  cutOff: DiscoveryBlockedCutOff,
  ticket: Ticket,
  handedBack: boolean,
): InvocationStandDown {
  return cutOff.kind === "limit-refused"
    ? { reason: "provider-limit", limitRefusal: cutOff.limitRefusal, ticket, handedBack }
    : { reason: "provider-failure", providerFailure: cutOff.providerFailure, ticket, handedBack };
}

/** What a trigger may hand the loop beyond its ports. */
export interface MorningLoopOptions {
  /**
   * Aborted to stop the invocation by hand: nothing further starts, and the
   * invocation finishes as any stand-down does — iterations in progress finish
   * and are reported, and the summary publishes.
   */
  stop?: AbortSignal;
  /**
   * This invocation's own journal record identity, given by whichever entry
   * point opened it — the loop does not know its own invocation record
   * otherwise. Used to free worked-today entries a dead in-flight invocation
   * recorded; see CONTEXT.md's "Worked today". Absent when no entry point
   * opened a journal record: nothing is freed.
   */
  invocation?: OpenInvocation;
}

/**
 * `invocation`'s own identity paired with the journal as it stands, for the
 * state session to tell a worked-today entry a dead in-flight invocation
 * recorded apart from one still protected. `undefined` when `invocation`
 * itself is absent — no lease, no journal identity at all. When the journal
 * cannot be read, `invocation`'s own identity is kept regardless — stamping
 * what this invocation records stays independent of freeing — but the
 * session still frees nothing; said on `progress` as `journal-unreadable`
 * rather than swallowed.
 */
async function currentInvocation(
  ports: MorningLoopPorts,
  invocation: OpenInvocation | undefined,
): Promise<CurrentInvocation | undefined> {
  if (invocation === undefined) {
    return undefined;
  }
  try {
    return { self: invocation, journal: await ports.store.loadJournal() };
  } catch (error: unknown) {
    notify(ports.progress, {
      kind: "journal-unreadable",
      error: errorMessage(error),
    });
    return { self: invocation };
  }
}

/**
 * One invocation of the morning loop: as many iterations as the registry has
 * eligible work for and the budget allows, each one project and one ticket.
 *
 * No run starts without the gate's say-so, and the gate is asked again before
 * every iteration rather than once at the top — what it reads is the state as
 * it stands when that run would start, every earlier run of the same morning
 * included, so a long morning stops mid-loop the moment headroom runs out.
 *
 * Up to the budget's `maxConcurrentIterations` iterations are in progress at
 * once: whenever fewer are, another is selected, gated and started. The gate
 * counts only the runs recorded so far, never those in progress. Once it
 * refuses, or the provider limit refuses a run, nothing further starts, and
 * the iterations already in progress finish and are reported. Tickets that
 * must not run together are kept apart only by blocking edges, which
 * selection already honours, since a blocker in progress is still open.
 *
 * A ticket worked today, by this invocation or an earlier one, is not selected
 * again until the next local calendar day — but only for as long as the loop
 * could not take its eligibility away itself: a hand-back the tracker
 * refused, or a review, an apply-review, a rebase or a resolved pull request
 * the loop could not close. Every other outcome either relabels or closes
 * the ticket, or says nothing about it at all, which already keeps selection
 * off it on its own; without the record, though, an unattended morning with
 * only one project registered would work that one write failure over and
 * over until the budget gate finally stopped it.
 *
 * The summary always publishes when the invocation worked something; a quiet
 * or broken invocation publishes only if none has been announced yet today,
 * so a loop firing every 15 minutes reports one quiet or broken morning rather than
 * up to ninety-six.
 *
 * A developer's stop is a stand-down like the other two: noticed wherever the
 * loop would otherwise start something, never by cutting short what is already
 * in progress, whose work is the very thing stopping by hand should keep.
 */
export async function morningLoop(
  ports: MorningLoopPorts,
  { stop, invocation }: MorningLoopOptions = {},
): Promise<InvocationReport> {
  const startedAt = ports.clock.now();
  const today = localDay(startedAt);
  // One slot per iteration, in the order they started. A slot is left empty
  // only by an iteration that threw.
  const outcomeSlots: (IterationOutcome | undefined)[] = [];
  // Populated from `selecting.verdicts()` once selecting exists to ask;
  // stays empty if the invocation never gets that far, the same as an
  // invocation that got that far but found an empty registry.
  let outcomes: ProjectOutcome[] = [];
  // Populated from `selecting.sweepReports()` alongside `outcomes`: what the
  // sweeps that run at each selection scan have to say.
  let scanReports: SweepReport[] = [];
  // Filled by `runSweeps` below, once per invocation: whether a project's uniform
  // files are stale, pins an older release, or has a failing workflow says
  // nothing about ticket selection, and a clone is too heavy to repeat per scan.
  const sweepReports: SweepReport[] = [];
  let loopTurns: LoopTurns | undefined;
  // Populated from `worked.freed()` once `worked` exists: every ticket a dead
  // in-flight invocation had recorded, freed for this invocation to select.
  let freedTickets: FreedWorkedTicket[] = [];

  let standDown: InvocationStandDown | undefined;
  let invocationFailure: string | undefined;
  // Set once `loadState` has succeeded, since only then is there a state
  // document to fold a successful publish's announcement back into. Absent
  // when the loop's own plumbing broke before that point — there is nothing
  // to write back then, as the final `catch` below already notes.
  let announcedOn: Day | undefined;
  // Read before anything can throw past it, and tolerated unreadable: the
  // notice is an aside that must never cost the invocation its own work.
  const selfUpdateFailure = await ports.store.loadSelfUpdateFailure().catch((error: unknown) => {
    console.warn(`Could not read the self-update failure: ${errorMessage(error)}`);
    return undefined;
  });
  let saveState: (() => Promise<void>) | undefined;
  try {
    const stored = await ports.store.loadState();
    announcedOn = stored.announcedOn;
    const salvages = salvageRecords(stored.salvages);
    const state = invocationState(
      { store: ports.store },
      stored,
      today,
      () => invocationStateRest(announcedOn, salvages.record()),
      await currentInvocation(ports, invocation),
    );
    freedTickets = state.freed();
    // Journaled before anything saves the state: the next save drops these
    // entries, so a record the process never closes must already name them.
    if (invocation !== undefined && freedTickets.length > 0) {
      await ports.store
        .recordFreed(
          invocation,
          freedTickets.map(({ ticket }) => ({
            repo: ticket.repo,
            number: ticket.number,
          })),
        )
        .catch((error: unknown) => {
          console.warn(
            `Could not record the freed entries on the journal: ${errorMessage(error)}`,
          );
        });
    }
    saveState = () => state.save();
    const modelDefaults = await ports.store.loadModelDefaults();
    // Built once and kept for the whole invocation, not once per iteration:
    // it is what remembers a project's "selected" verdict across scans and
    // where each registered project first landed in registry order.
    const selecting = invocationSelection(ports, state.projectStates(), state);
    // Built once too, over the invocation's own live view of recorded runs: a
    // run recorded between two consultations is exactly what the next one
    // counts.
    const gate = invocationBudgetGate(ports, state.projectStates());
    // Run once, ahead of the first iteration; why each sweep sits where it
    // does is on its entry in `SWEEPS`.
    await runSweeps(SWEEPS, { ports, state }, sweepReports);
    // Keyed by each iteration's own completion, so the tickets an in-progress
    // consultation names are exactly the ones still running when it asks —
    // never the one it is asking on behalf of, which is passed separately.
    const inProgress = new Map<Promise<void>, Ticket>();
    // Run once per turn of the loop below, ahead of selection; what they
    // settled is read back from `loopTurns` for the summary.
    loopTurns = startLoopTurnSweeps(SWEEPS, { ports, state });
    const sweepTurn = loopTurns.next;
    // What an iteration in progress threw, rethrown once the others finish:
    // only a port breaking its own contract gets here.
    const thrown: unknown[] = [];
    // Read from the budget before every start. Nothing is in progress before
    // the first, so there is no limit to wait on until then.
    let concurrencyLimit: IterationLimit | undefined;
    const stopped = (): boolean => {
      // Read here rather than from an abort listener, so a stop landing after
      // the loop has already finished never changes a report built without it.
      if (stop?.aborted === true) {
        standDown ??= { reason: "stopped" };
      }
      return standDown !== undefined || thrown.length > 0;
    };
    try {
      for (;;) {
        while (
          concurrencyLimit !== undefined &&
          inProgress.size >= concurrencyLimit
        ) {
          await Promise.race(inProgress.keys());
        }
        // A stop caught here, before the first `next`, means the invocation
        // sweeps nothing this run: a stop is a developer asking the loop to
        // do nothing further, and a conflict sweep — unlike the budget gate —
        // is one of the things it would otherwise do, its zero agent cost
        // notwithstanding.
        if (stopped()) {
          break;
        }

        await sweepTurn();
        const chosen = await selecting.next(
          new Set(
            [...inProgress.values()].flatMap((running) =>
              running.pullRequest === undefined ? [] : [running.pullRequest.url],
            ),
          ),
        );
        if (chosen === undefined) {
          // An iteration in progress can still queue work — a finished run's
          // review ticket — or release a ticket held back because it shares
          // that run's pull request, so nothing left means nothing left once
          // none is.
          if (inProgress.size === 0) {
            break;
          }
          await Promise.race(inProgress.keys());
          continue;
        }
        // A refusal can land while the registry was being read.
        if (stopped()) {
          break;
        }
        const { ticket } = chosen;
        // Announced as an iteration starts, before the sandbox is ever
        // invoked — the earliest point there is anything to narrate.
        notify(ports.progress, {
          kind: "iteration-selected",
          ticket,
        });

        // Ahead of the gate as well as of the run: handing a ticket back
        // spends nothing, so a morning the gate refuses still gives the
        // developer the ticket they need to fix.
        const resolution = resolveModel(ticket, modelDefaults);
        const unusableLabel =
          resolution.kind === "unusable" ? resolution.failure : unusableSizeLabel(ticket);
        if (unusableLabel !== undefined) {
          outcomeSlots.push(
            await handBackAheadOfGate(
              ports,
              chosen.project.repo,
              ticket,
              unusableLabel,
              state,
            ),
          );
          continue;
        }

        // Asked immediately before this run and never earlier, so the
        // windows it reads are the ones in force when the run would start,
        // not the state the invocation opened with.
        const {
          standDown: refusal,
          budget,
          estimateCharged,
          estimateBasis,
        } = await gate.consult(ticket, [...inProgress.values()]);
        concurrencyLimit = budget.maxConcurrentIterations;
        if (refusal !== undefined) {
          // The first refusal is the stand-down, whichever of the two it was.
          standDown ??= { ...refusal, refused: chosen.project.repo };
          // Announced before any work starts, not only in the invocation report.
          notify(ports.progress, {
            kind: "stood-down",
            ticket,
            ...refusal,
          });
          break;
        }

        // Saved before the sandbox starts, not only at the end: a process
        // killed mid-run never reaches the final save, and would otherwise
        // free the ticket for the next firing the same day. Recorded, too, is
        // what keeps a ticket in progress from being selected again.
        await state.ticketSelected(ticket, localDay(ports.clock.now()));
        if (stopped()) {
          state.selectionAbandoned(ticket);
          break;
        }

        const { repo } = chosen.project;
        const model = resolution.kind === "resolved" ? resolution.model : undefined;
        // Reported where it started, however long it then takes to finish.
        const slot = outcomeSlots.push(undefined) - 1;
        const completion: Promise<void> = work(
          ports,
          chosen,
          state,
          spendCeilingForTicket(ticket, budget),
          model,
          salvages,
        )
          .then(
            async (iteration) => {
              outcomeSlots[slot] = {
                repo,
                ticket,
                ...(model !== undefined && { ...modelParts(model), modelSource: model.source }),
                estimateCharged,
                estimateBasis,
                ...iteration,
              } as IterationOutcome;

              // An infrastructure failure, a limit refusal, a provider
              // failure or a budget exhaustion says nothing about the ticket,
              // so it is left free for a later firing today — one that finds
              // the setup fixed, the provider limit reset, the provider
              // answering again, or simply enough of the ceiling left to
              // finish the job. So is a ticket whose own tracker write
              // landed: the loop already took its eligibility away, so the
              // record has nothing left to protect, and a developer who
              // re-applies ready-for-agent the same day gets a later firing
              // rather than silence.
              state.iterationEnded(ticket, iteration);
              noteFailure(ports, ticket, iteration);
              await recordFiledDiscoveries(ports, ticket, iteration);

              // A cut-off run — a limit refusal or a provider failure,
              // direct or carried by a discovery-blocked iteration whose run
              // was cut off before it filed the blocking discovery — stops
              // every run after it the same way, so nothing further starts.
              // The iterations already in progress are left to finish on
              // their own.
              const cutOff = cutOffOf(iteration);
              if (cutOff !== undefined) {
                const handedBack =
                  iteration.kind === "discovery-blocked" &&
                  iteration.handedBack.outcome !== "refused";
                standDown ??= cutOffStandDown(cutOff, ticket, handedBack);
                if (cutOff.kind === "limit-refused") {
                  // Announced the instant the provider refuses, not only once
                  // the invocation report is written — the developer would
                  // otherwise hear nothing until every iteration still in
                  // progress finished on its own.
                  notify(ports.progress, {
                    kind: "provider-limited",
                    ticket,
                    limitRefusal: cutOff.limitRefusal,
                  });
                }
              }
            },
            (error: unknown) => {
              thrown.push(error);
              notify(ports.progress, {
                kind: "iteration-failed",
                ticket,
                reason: errorMessage(error),
              });
            },
          )
          .finally(() => inProgress.delete(completion));
        inProgress.set(completion, ticket);
      }
    } finally {
      // Never rejects: each iteration's own settling catches what it threw.
      await Promise.all(inProgress.keys());
      // Read back out here rather than only on the happy path, so a for loop
      // that throws still reports every verdict scanned before that — the
      // same partial account `iterations` already carries for the runs made
      // before it.
      outcomes = selecting.verdicts();
      // The scan sweeps' reports, read back the same way.
      scanReports = selecting.sweepReports();
      // State is written back at the end of every invocation, including one that
      // worked nothing and one whose run failed part way, so that a machine
      // which has run the loop always has a state document to read next morning.
      // A run that fell over still spent tokens, and the morning it spent them
      // on is exactly the one worth having recorded.
      await saveState();
    }
    if (thrown.length > 0) {
      throw thrown[0];
    }
  } catch (error: unknown) {
    // Nothing above this point throws by design — a run that fails is
    // described, not raised. Reaching here means the loop's own plumbing
    // broke instead: a registry that would not parse, a port that could
    // not be reached before a single iteration ran, or one that broke its
    // own contract. `loadState` failing this
    // way means there is nothing to write back, unlike a failure from inside
    // the loop, which the `finally` above already saved. Caught rather than
    // left to propagate, so the developer still gets a summary that says
    // what happened instead of losing the account of it to an invocation
    // that never reached the write below.
    invocationFailure = errorMessage(error);
  }

  const iterations = outcomeSlots.filter(
    (iteration): iteration is IterationOutcome => iteration !== undefined,
  );
  const facts: SummaryFacts = {
    projects: outcomes,
    iterations,
    standDown,
    invocationFailure,
    // The scan sweeps' first, then the once-per-invocation sweeps', then the
    // loop-turn sweeps', each in `SWEEPS` order.
    sweepReports: [...scanReports, ...sweepReports, ...(loopTurns?.reports() ?? [])],
    freedFromDeadInvocation: freedTickets,
    selfUpdateFailure,
  };

  // Last, so a morning that worked something still gets its state recorded
  // above even if the tracker refuses to publish the summary these facts come
  // to.
  const report = await composeInvocationReport(ports.tracker, {
    startedAt,
    facts,
    repoHost: ports.repoHost,
    alreadyAnnouncedToday: hasAnnouncedOn(announcedOn, today),
  });

  // Recorded only now that the publish is known to have succeeded, and only
  // when there is a state document to fold it back into. A fault saving it is
  // the state document's, not the publish's, and must never read back as a
  // publish that failed when the summary in fact went out.
  if (report.summaryLocation !== undefined && saveState !== undefined) {
    announcedOn = today;
    await saveState();
  }

  // Only once the summary naming it is out: a publish that failed leaves the
  // streak unannounced, so the next firing says it again.
  if (report.summaryLocation !== undefined && selfUpdateFailure !== undefined) {
    await ports.store.markSelfUpdateFailureAnnounced(selfUpdateFailure).catch((error: unknown) => {
      console.warn(`Could not mark the self-update failure announced: ${errorMessage(error)}`);
    });
  }

  return report;
}

/**
 * Hands `ticket` back ahead of the gate, for `ending`: unusable model labels,
 * or a size label naming no size the budget document knows. Recorded as
 * worked today and saved before the hand-back is posted — `ticketSelected`'s
 * own save-at-once guarantee, so a process stopped mid-post still leaves the
 * ticket recorded, and a hand-back the tracker refuses still keeps a later
 * firing the same day from selecting the ticket again. One that landed frees
 * it per `freesTicketToday`. Nothing is cloned or spent, since no run ever
 * starts.
 *
 * Carries `ticketSelected`'s own failure contract along with its guarantee: a
 * save that fails takes the ticket back off the record and rethrows, so the
 * hand-back this call was about to post never goes out, and the throw
 * escapes to `morningLoop`'s own outer catch — a store fault here aborts the
 * whole invocation, the same as one on the pre-sandbox path.
 */
async function handBackAheadOfGate(
  ports: MorningLoopPorts,
  repo: RepoSlug,
  ticket: Ticket,
  ending: AheadOfGateFailure,
  invocation: Pick<InvocationState, "ticketSelected" | "iterationEnded">,
): Promise<IterationOutcome> {
  await invocation.ticketSelected(ticket, localDay(ports.clock.now()));
  const handedBack = await handBack(ports, ticket, ending);
  const iteration: Failed = { kind: "failed", failure: ending, handedBack };
  invocation.iterationEnded(ticket, iteration);
  noteFailure(ports, ticket, iteration);
  return { repo, ticket, ...iteration };
}

/**
 * Keeps in the manager home every discovery `iteration` filed, against the
 * ticket it was filed on — the implementation or supertask a cross-target
 * run's discoveries landed on, else `ticket` itself — so the developer who
 * missed its toast still finds it. A discovery the tracker refused was never
 * filed and is not kept. Never throws: a failed write is reported on the
 * console, since the discovery is already on its ticket.
 */
async function recordFiledDiscoveries(
  ports: Pick<MorningLoopPorts, "store" | "clock">,
  ticket: Ticket,
  iteration: Iteration,
): Promise<void> {
  const report = discoveryReportOf(iteration);
  if (report === undefined || report.routing.filed.length === 0) {
    return;
  }
  const { repo, number } = report.crossTarget ?? ticket;
  const filedAt = ports.clock.now();
  try {
    await ports.store.recordDiscoveries(
      report.routing.filed.map(({ discovery }) => ({
        repo,
        number,
        kind: discovery.kind,
        title: discovery.title,
        filedAt,
      })),
    );
  } catch (error: unknown) {
    console.warn(
      `Could not record the discoveries filed on ${repo}#${number}: ${errorMessage(error)}`,
    );
  }
}

/** Announces `iteration` if it failed, naming why, the instant it ends. */
function noteFailure(ports: MorningLoopPorts, ticket: Ticket, iteration: Iteration): void {
  const failure = failureOf(iteration);
  if (failure !== undefined) {
    notify(ports.progress, {
      kind: "iteration-failed",
      ticket,
      reason: failureReason(ticket, failure),
    });
  }
}

/** The `transcript` field a `handBack` ending wants, present only when `transcript` is. */
function transcriptField(transcript: TranscriptPath | undefined): { transcript?: TranscriptPath } {
  return transcript === undefined ? {} : { transcript };
}

/**
 * The second step: run the selected ticket and record what that cost. An
 * implementation ticket hands its work over as a draft pull request with a
 * review queued against it, or — when the agent gave up — puts the ticket back
 * in the developer's hands. An infrastructure failure, a limit refusal, a
 * provider failure or a budget exhaustion leaves the ticket untouched. A
 * review ticket's own run posts its findings itself and is closed once it
 * has; an apply-review
 * ticket's pushes and replies itself, and is closed once the repo host shows
 * every thread answered; a rebase ticket's force-pushes itself, and is closed
 * once the repo host no longer reports its pull request conflicting; and a
 * spec review ticket's run reviews the repo against its supertask and is
 * handed back with its findings, never closed.
 *
 * A failed run ends this iteration rather than the invocation: it is
 * reported, and the loop goes on to consider the next iteration.
 */
async function work(
  ports: MorningLoopPorts,
  selection: Selection,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
  salvages: Salvages,
): Promise<Iteration> {
  if (isRebaseTicket(selection.ticket)) {
    return await runRebase(
      ports,
      selection.project,
      selection.ticket,
      invocation,
      spendCeiling,
      model,
    );
  }
  if (isApplyReviewTicket(selection.ticket)) {
    return await runApplyReview(
      ports,
      selection.project,
      selection.ticket,
      invocation,
      spendCeiling,
      model,
    );
  }
  if (isReviewTicket(selection.ticket)) {
    return await runReview(
      ports,
      selection.project,
      selection.ticket,
      invocation,
      spendCeiling,
      model,
      selection.project.turbo,
    );
  }
  if (isSpecReviewTicket(selection.ticket)) {
    return await runSpecReview(
      ports,
      selection.project,
      selection.ticket,
      invocation,
      spendCeiling,
      model,
    );
  }
  if (isUxReviewTicket(selection.ticket)) {
    return await runUxReview(
      ports,
      selection.project,
      selection.ticket,
      invocation,
      spendCeiling,
      model,
    );
  }
  if (isDesignReviewTicket(selection.ticket)) {
    return await runDesignReview(
      ports,
      selection.project,
      selection.ticket,
      invocation,
      spendCeiling,
      model,
    );
  }

  const returned = await attemptRun(
    ports,
    selection,
    invocation,
    spendCeiling,
    model,
    salvages.get(selection.ticket)?.branch,
  );
  // An infrastructure failure says nothing about the ticket, so the ticket is
  // left exactly as it was: the summary names the setup to fix instead.
  if (returned.kind === "failed") {
    return returned;
  }

  // A variant is exactly one kind, so nothing here turns on the order the
  // failing kinds are checked in.
  const { outcome: run, checkout } = returned;
  if (run.kind === "sandbox-failed") {
    // The agent already ran and spent — recorded against the project above,
    // same as any other run — but the sandbox is what failed, so the ticket
    // is left exactly as an infrastructure failure leaves it: not handed
    // back, and eligible to come round again.
    const salvage = await infrastructureFailureSalvage(
      ports,
      checkout,
      salvages,
      selection.ticket,
      run,
    );
    return {
      kind: "failed",
      tokensUsed: run.tokensUsed,
      failure: {
        kind: "infrastructure",
        reason: run.reason,
        tokensUsed: run.tokensUsed,
        ...(salvage !== undefined && { salvage }),
      },
    };
  }
  if (run.kind === "limit-refused") {
    // Salvaged rather than discarded, unlike a provider failure's branch
    // below: a next run for this ticket can still resume on it, per
    // CONTEXT.md's "Cut off" and "Salvage".
    return routeCutOffDiscoveriesOrBlock(
      ports,
      selection.ticket,
      run,
      (run) =>
        salvageableBranchOutcome(ports, checkout, salvages, selection.ticket, run).then((discard) =>
          cutOffRunOutcome(run, discard),
        ),
      { checkout, salvages, run },
    );
  }
  if (run.kind === "budget-exhausted") {
    // Salvaged exactly as a limit refusal's branch is — its own ceiling says
    // nothing about the ticket, only that this run ran out of room — but
    // never a `cutOffRunOutcome`: unlike a limit refusal, this run's own
    // ceiling says nothing about the next run's, so it must not stand the
    // invocation down.
    return budgetExhaustedRunOutcome(
      run,
      await salvageableBranchOutcome(ports, checkout, salvages, selection.ticket, run),
    );
  }
  if (run.kind === "provider-failed") {
    // Discarded, same as any other cut-off run's branch, per CONTEXT.md's
    // "Cut off" — unlike a limit refusal's above, kept as a salvage.
    return routeCutOffDiscoveriesOrBlock(
      ports,
      selection.ticket,
      run,
      (run) => discardBranch(ports.repoHost, checkout, run).then((discard) => cutOffRunOutcome(run, discard)),
      { checkout, salvages, run },
    );
  }
  if (run.kind === "model-refused") {
    // A model refusal ends the ticket's run on its own terms, whatever it
    // continued from, so it retires the ticket's salvage record. See
    // CONTEXT.md's "Salvage".
    await retireSalvage(ports, checkout, salvages, selection.ticket, run.branch);
    return handModelRefusedBack(
      ports,
      selection.ticket,
      run.refusal,
      run.tokensUsed,
      run.transcript,
      { checkout, run },
    );
  }
  // Routed before either of the run's own endings — finished or gave up — is
  // decided: a blocking discovery replaces both, per CONTEXT.md's "Discovery"
  // and "Hand back". Either way the ticket's salvage record is retired, the
  // same as any other gave-up run's branch; see CONTEXT.md's "Salvage".
  const routing = await routeOrBlock(ports, selection.ticket, run, {
    worked: { checkout, salvages, run },
    ownTicketStaysReady: true,
  });
  if ("blocked" in routing) {
    return routing.blocked;
  }
  const { routed } = routing;
  // A prerequisite that named an already-ticketed, still-open issue blocked
  // it directly rather than opening a new one — `routeOrBlock` never treats
  // that as blocking, since the run itself is not the developer's problem —
  // but per CONTEXT.md's "Discovery" the ticket it named is not handed back
  // for it either: it keeps ready-for-agent, and the comment `fileDiscovery`
  // already posted is the only word it gets. This is the one call site
  // `routed.target` is ever this run's own ticket rather than a cross target,
  // so it is the one place that still has to check.
  if (routed !== undefined && blockedOnExistingOwnTicket(routed)) {
    await retireSalvage(ports, checkout, salvages, selection.ticket, run.branch);
    return blockedOnExistingOutcome(ports, checkout, run, routed);
  }
  if (run.kind === "finished") {
    await retireSalvage(ports, checkout, salvages, selection.ticket, run.branch);
    return withDiscoveries(
      await handOver(ports, run, checkout, selection.ticket, selection.project.manager),
      routed,
    );
  }

  await retireSalvage(ports, checkout, salvages, selection.ticket, run.branch);
  const failure: GaveUp = { kind: "gave-up", reason: run.reason };
  const handedBack = await handBack(ports, selection.ticket, {
    ...failure,
    ticketKind: "implementation",
    output: run.output,
    checkout,
    run,
  });
  const gaveUp: Failed = {
    kind: "failed",
    run,
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    failure,
    handedBack,
  };
  return withDiscoveries(gaveUp, routed);
}

/**
 * `iteration`, with `routed`'s own routing and cross-target attached.
 * Unchanged when there was nothing to route.
 */
function withDiscoveries<T extends { discoveryReport?: DiscoveryReport }>(
  iteration: T,
  routed: RoutedDiscoveries | undefined,
): T {
  if (routed === undefined) {
    return iteration;
  }
  return {
    ...iteration,
    discoveryReport: {
      routing: routed.routing,
      ...(routed.crossTarget !== undefined && { crossTarget: routed.crossTarget }),
    },
  };
}

/**
 * Whether `routed` carries a prerequisite that named an already-ticketed,
 * still-open issue and blocked it directly — `"blocked-on-existing"`, per
 * `FiledDiscovery`. Landed on `routed.target`, whatever ticket that is: the
 * run's own for an implementation run, or the implementation ticket it
 * cross-targets for a pull-request ticket's run. `routeOrBlock` already
 * answers `{ routed }` rather than `{ blocked }` for one of these, since it is
 * not blocking; this is what tells that apart from a run that filed nothing of
 * the kind at all, which still goes on to finish or give up exactly as before.
 */
function leavesBlockedOnExisting(routed: RoutedDiscoveries): boolean {
  return routed.routing.filed.some(
    (filed) => filed.action === "blocked-on-existing" || opensBlockingTicket(filed),
  );
}

/**
 * `routed`, when `ownTicketStaysReady` and the discoveries landed on the run's
 * own ticket, with every prerequisite that opened a discovered ticket no
 * longer counted blocking: per CONTEXT.md's "Discovery" the `blocked_by` edge
 * alone holds the ticket back, so it keeps ready-for-agent and its grants
 * rather than being handed back. A correction still blocks, and with it the
 * hand-back, so every prerequisite stays blocking beside one.
 */
function withoutOpenedPrerequisites(
  routed: RoutedDiscoveries | undefined,
  ownTicketStaysReady: boolean,
): RoutedDiscoveries | undefined {
  if (routed === undefined || !ownTicketStaysReady || routed.crossTarget !== undefined) {
    return routed;
  }
  const { routing } = routed;
  if (routing.blocking.some((discovery) => discovery.kind === "correction")) {
    return routed;
  }
  const opened = new Set(routing.filed.filter(opensBlockingTicket).map((filed) => filed.discovery));
  if (opened.size === 0) {
    return routed;
  }
  return {
    ...routed,
    routing: {
      ...routing,
      blocking: routing.blocking.filter((discovery) => !opened.has(discovery)),
    },
  };
}

/**
 * As `leavesBlockedOnExisting`, narrowed to a `Blocked on:` landed on the
 * run's own ticket rather than a cross target — true only for an
 * implementation run, whose target is its own ticket.
 */
function blockedOnExistingOwnTicket(routed: RoutedDiscoveries): boolean {
  return routed.crossTarget === undefined && leavesBlockedOnExisting(routed);
}

/**
 * Names on `ticket` each discovered ticket its run opened to block it, since
 * `fileDiscovery` comments only for an existing blocker. A failed comment is
 * logged, not thrown: the `blocked_by` edge is what blocks, and the run's
 * outcome stands without the explanation.
 */
async function commentOpenedBlockers(
  ports: MorningLoopPorts,
  ticket: Ticket,
  routed: RoutedDiscoveries,
): Promise<void> {
  for (const filed of routed.routing.filed) {
    if (!opensBlockingTicket(filed)) {
      continue;
    }
    try {
      await ports.tracker.comment(
        ticket,
        `Blocked on ${ticketReference(filed.ticket)} until it closes: ${filed.discovery.title}`,
      );
    } catch (error) {
      console.warn(
        `Could not comment on ${ticketReference(ticket)} that it is blocked on ${ticketReference(filed.ticket)}: ${errorMessage(error)}`,
      );
    }
  }
}

/**
 * The outcome for an implementation run whose ticket `blockedOnExistingOwnTicket`
 * found blocked on an existing issue instead: its branch discarded exactly as
 * a `DiscoveryBlocked` run's is, whatever it committed or would otherwise
 * have finished, and no call to `handBack` — the ticket keeps ready-for-agent,
 * per CONTEXT.md's "Discovery", and the comment naming the blocker is the only
 * word it gets: `fileDiscovery`'s for an existing issue, `routeOrBlock`'s for
 * a ticket the run opened.
 */
async function blockedOnExistingOutcome(
  ports: MorningLoopPorts,
  checkout: Checkout,
  run: RunFinished | RunGaveUp,
  routed: RoutedDiscoveries,
): Promise<BlockedOnExisting> {
  const discard = await discardBranch(ports.repoHost, checkout, run);
  return {
    kind: "blocked-on-existing",
    discoveryReport: { routing: routed.routing },
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    branch: run.branch,
    discard,
  };
}

/**
 * The discard a limit-refused or a budget-exhausted run's branch gets:
 * salvaged, when it carries commits of its own, past any salvage it resumed —
 * kept in the checkout, and recorded against `ticket`'s salvage record, so its
 * next run can continue on it (see CONTEXT.md's "Salvage") — or discarded as
 * any other cut-off run's branch otherwise, since a run that added no commit
 * left nothing to salvage and says nothing new about an existing record.
 * Shared by both: a budget exhaustion is kept exactly as a limit refusal's
 * branch is, even though it never stands the invocation down the way a limit
 * refusal does.
 */
async function salvageableBranchOutcome(
  ports: MorningLoopPorts,
  checkout: Checkout,
  salvages: Salvages,
  ticket: Ticket,
  run: RunLimitRefused | RunBudgetExhausted,
): Promise<Discard> {
  const resumed = new Set(run.resumedCommits);
  if (run.commits.every((commit) => resumed.has(commit))) {
    return { kind: "none" };
  }
  await discardStaleSalvage(ports, checkout, salvages, ticket, run.branch);
  const { branch, stopShorts } = salvages.recordStopShort(ticket, run.branch);
  return { kind: "salvaged", branch, stopShorts };
}

/**
 * The salvage a post-start infrastructure failure's branch gets, when it had
 * already reached the checkout and carries commits — kept where it landed,
 * and recorded against `ticket`'s salvage record with its existing count of
 * stop-shorts left untouched (see CONTEXT.md's "Salvage") — undefined
 * otherwise, since a branch never fetched back, or one that committed
 * nothing, left nothing to salvage.
 */
async function infrastructureFailureSalvage(
  ports: MorningLoopPorts,
  checkout: Checkout,
  salvages: Salvages,
  ticket: Ticket,
  run: RunSandboxFailed,
): Promise<Salvaged | undefined> {
  if (run.branch === undefined || run.commits === undefined || run.commits.length === 0) {
    return undefined;
  }
  await discardStaleSalvage(ports, checkout, salvages, ticket, run.branch);
  const { branch, stopShorts } = salvages.recordInfrastructureFailure(ticket, run.branch);
  return { branch, stopShorts };
}

/**
 * The draft pull request a finished run's commits wait in, and the review
 * queued against it.
 *
 * Either way the run finished, its ticket leaves the queue: relabelled
 * ready-for-human and commented on, so tomorrow's invocation cannot select it
 * again. A run that committed nothing has no pull request and no review to
 * name, so the comment says only that; a review ticket's own run never
 * reaches here — its handover is comments on the pull request it already
 * names, not a pull request of its own.
 *
 * A handover that fails part way is a failed iteration rather than a thrown
 * one, so the invocation goes on: see `HandoverFailed`.
 *
 * Only a run that finished. A failed agent's commits never reach here — they
 * go to `discardBranch` instead, because they are not work to review.
 *
 * `manager` skips the uniform-file check below: the manager's own registered
 * project (`RegisteredProject.manager`) is where `UNIFORM_FILES` are the
 * source, not a copy, so a run there touching one is legitimate work, not
 * drift.
 */
async function handOver(
  ports: MorningLoopPorts,
  run: RunFinished,
  checkout: Checkout,
  ticket: Ticket,
  manager: true | undefined,
): Promise<Finished | Failed> {
  if (run.commits.length === 0) {
    const handedBack = await handBack(ports, ticket, { kind: "finished", run });
    return { kind: "finished", run, tokensUsed: run.tokensUsed, handedBack };
  }

  if (manager === undefined) {
    let touched: string[];
    try {
      touched = await touchedUniformFiles(ports.repoHost, checkout, run.branch);
    } catch (error: unknown) {
      // The same checkout state (typically no `origin/HEAD`) that would have
      // failed the push inside `openDraftPullRequest` below fails this read
      // first — handled the same way, so a run whose checkout cannot be
      // diffed is no worse off than one whose branch could not be pushed.
      return handoverFailed(
        ports,
        ticket,
        run,
        `its diff could not be read: ${errorMessage(error)}`,
        { kind: "unpushed", checkout },
      );
    }
    if (touched.length > 0) {
      return uniformFilesTouchedOutcome(ports, ticket, checkout, run, touched);
    }
  }

  const opening = await ports.repoHost.openDraftPullRequest(
    checkout,
    run.branch,
    ticket,
    run.gist,
    run.nits,
    run.announcement,
  );
  if (opening.kind === "unpushed") {
    return handoverFailed(
      ports,
      ticket,
      run,
      `it was not pushed: ${opening.failure}`,
      { kind: "unpushed", checkout },
    );
  }
  if (opening.kind === "pushed") {
    return handoverFailed(
      ports,
      ticket,
      run,
      `it was pushed, but ${opening.failure}`,
      { kind: "pushed" },
    );
  }
  const { pullRequest } = opening;

  // Best effort: the pull request is open and carries the same text in its
  // body, so a comment that cannot be posted must not fail the handover.
  // Only an announceable ticket's run is asked for one, so one volunteered
  // on any other is ignored, as the pull request body ignores it.
  if (ticket.announceable === true && run.announcement !== undefined) {
    try {
      await ports.tracker.comment(ticket, announcementComment(run.announcement));
    } catch {
      // Best effort: the pull request body carries the same text.
    }
  }

  // Queued here rather than asked of the agent that wrote the code: an agent
  // that ran out of steam cannot forget to, and the review it asks for is a
  // run of its own rather than the tail of the one being reviewed.
  let reviewTicket: Ticket;
  try {
    reviewTicket = await ports.tracker.createReviewTicket(ticket, pullRequest);
  } catch (error: unknown) {
    return handoverFailed(
      ports,
      ticket,
      run,
      `the review ticket could not be created: ${errorMessage(error)}`,
      { kind: "opened", pullRequest },
    );
  }

  const handover = { pullRequest, reviewTicket };
  const handedBack = await handBack(ports, ticket, { kind: "finished", run, handover });

  return { kind: "finished", run, tokensUsed: run.tokensUsed, handover, handedBack };
}

/**
 * The uniform files (`UNIFORM_FILES`) a run's own diff touches, in
 * `UNIFORM_FILES`'s own order — empty when it touches none.
 */
async function touchedUniformFiles(
  repoHost: RepoHost,
  checkout: Checkout,
  branch: Branch,
): Promise<string[]> {
  return uniformFilesAmong(await repoHost.readChangedPaths(checkout, branch));
}

/**
 * A finished run whose diff touches a uniform file, as the failed iteration
 * it comes to: the branch is left unpushed, and the ticket is handed back
 * naming the files touched — see CONTEXT.md's "Uniform files". Never a
 * `Finished`, even though the run did: a project-local pull request is
 * exactly the drift a uniform file exists to prevent, so this is no more
 * delivered than a handover that failed part way.
 */
async function uniformFilesTouchedOutcome(
  ports: MorningLoopPorts,
  ticket: Ticket,
  checkout: Checkout,
  run: RunFinished,
  files: string[],
): Promise<Failed> {
  const failure: UniformFilesTouched = { kind: "uniform-files-touched", files };
  const handedBack = await handBack(ports, ticket, {
    ...failure,
    ticketKind: "implementation",
    checkout,
    run,
  });
  return {
    kind: "failed",
    run,
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    failure,
    handedBack,
  };
}

/**
 * A finished run whose handover failed, as the failed iteration it comes to:
 * its ticket handed back with a comment naming where the work is.
 */
async function handoverFailed(
  ports: MorningLoopPorts,
  ticket: Ticket,
  run: RunFinished,
  reason: string,
  where: HandoverReach,
): Promise<Failed> {
  const failure: HandoverFailed = {
    kind: "handover-failed",
    reason,
    branch: run.branch,
    where,
  };
  const handedBack = await handBack(ports, ticket, { ...failure, ...transcriptField(run.transcript) });
  return {
    kind: "failed",
    run,
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    failure,
    handedBack,
  };
}

/**
 * Hands a ticket back for a model the agent CLI refused: on an implementation
 * ticket, `worked` names the branch its run left, so its own hand-back
 * discards it; a review, apply-review or rebase ticket's own run never
 * creates one, so `worked` is left out.
 */
async function handModelRefusedBack(
  ports: MorningLoopPorts,
  ticket: Ticket,
  refusal: ModelRefusal,
  tokensUsed: TokenCount,
  transcript: TranscriptPath | undefined,
  worked?: { checkout: Checkout; run: RunModelRefused },
): Promise<Failed> {
  const failure = modelRefused(ticket, refusal);
  const handedBack = await handBack(ports, ticket, {
    ...failure,
    ...(worked !== undefined && { worked }),
    ...transcriptField(transcript),
  });
  return {
    kind: "failed",
    ...(worked !== undefined && { run: worked.run }),
    tokensUsed,
    ...(transcript !== undefined && { transcript }),
    failure,
    handedBack,
  };
}

/**
 * `run`'s own cut-off, as `DiscoveryBlocked.cutOff` carries it — the one
 * place a limit refusal or a provider failure's own words become the shape
 * `routeOrBlock` attaches when it blocks a cut-off run, for every run kind
 * that can hit one.
 */
function discoveryBlockedCutOff(run: {
  kind: "limit-refused" | "provider-failed";
  words: string;
}): DiscoveryBlockedCutOff {
  return run.kind === "limit-refused"
    ? { kind: "limit-refused", limitRefusal: run.words }
    : { kind: "provider-failed", providerFailure: run.words };
}

/**
 * Hands a ticket back for a blocking discovery — a correction or a
 * prerequisite the run filed — per CONTEXT.md's "Discovery" and "Hand back":
 * the run's own ticket is handed back exactly as a gave-up run's is, whatever
 * the agent went on to commit, would otherwise have finished, or was cut off
 * by the provider mid-run — the correction or prerequisite is no less true
 * for the provider having run out. `worked` names the branch an
 * implementation run left, so its own hand-back discards it; a review,
 * apply-review, rebase or spec review ticket's own run never creates one, so
 * `worked` is left out. `routed.crossTarget` is named on the hand-back only
 * when it is set — a pull request or a spec review ticket's run, whose
 * discoveries land on its implementation ticket or supertask rather than the
 * ticket handed back here. `cutOff` is set only when the run that filed the
 * discovery was also cut off, so the iteration still carries what stands the
 * invocation down. `output`, present only for a spec review ticket's own run,
 * is inlined on the hand-back too: a spec review has nowhere else to post its
 * report, so the discovery that blocked it would otherwise throw the rest of
 * the report away.
 */
async function discoveryBlockedOutcome(
  ports: MorningLoopPorts,
  ticket: Ticket,
  routed: RoutedDiscoveries,
  tokensUsed: TokenCount,
  transcript: TranscriptPath | undefined,
  worked?: WorkedBranch,
  cutOff?: DiscoveryBlockedCutOff,
  output?: string,
): Promise<DiscoveryBlocked> {
  const { crossTarget } = routed;
  const handedBack = await handBack(ports, ticket, {
    kind: "discovery-blocked",
    discoveries: routed.routing.blocking,
    ...(crossTarget !== undefined && { crossTarget }),
    ...(worked !== undefined && { worked }),
    ...(output !== undefined && { output }),
    ...transcriptField(transcript),
  });
  return {
    kind: "discovery-blocked",
    discoveryReport: {
      routing: routed.routing,
      ...(crossTarget !== undefined && { crossTarget }),
    },
    tokensUsed,
    ...(transcript !== undefined && { transcript }),
    handedBack,
    ...(cutOff !== undefined && { cutOff }),
  };
}

/**
 * Routes `outcome`'s own discoveries against `ticket` and, when one of them
 * blocks, hands the ticket back for it — shared by every run kind's own
 * gave-up, otherwise-successful and cut-off paths alike, each of which
 * replaces its ending with a blocking discovery's hand-back the same way, per
 * CONTEXT.md's "Discovery" and "Hand back". `worked` names the branch an
 * implementation run left — a review, apply-review, rebase or spec review run
 * never creates one, so its own calls leave it out — and, when given, is also
 * the salvage record a block retires: discarded and cleared exactly as any
 * other ending that leaves nothing to resume does, per CONTEXT.md's "Salvage".
 * `cutOff` is set only on a cut-off run's own call, so a block still carries
 * what stands the invocation down. `output`, passed only by a spec review
 * run, is its own report — see `discoveryBlockedOutcome`.
 * `ownTicketStaysReady`, passed only by an implementation run's own call, lets
 * a prerequisite that opened a discovered ticket leave the run's own ticket
 * ready-for-agent — see `withoutOpenedPrerequisites`.
 */
async function routeOrBlock(
  ports: MorningLoopPorts,
  ticket: Ticket,
  outcome: {
    tokensUsed: TokenCount;
    transcript?: TranscriptPath;
    discoveries?: Discovery[];
    discoveriesDropped?: number;
  },
  options?: {
    worked?: WorkedBranch & { salvages: Salvages };
    cutOff?: DiscoveryBlockedCutOff;
    output?: string;
    ownTicketStaysReady?: boolean;
  },
): Promise<{ routed: RoutedDiscoveries | undefined } | { blocked: DiscoveryBlocked }> {
  const routedAsFiled = await routeRunDiscoveries(
    ports.tracker,
    ticket,
    outcome.discoveries,
    outcome.discoveriesDropped,
  );
  const routed = withoutOpenedPrerequisites(routedAsFiled, options?.ownTicketStaysReady === true);
  if (routed !== routedAsFiled && routed !== undefined) {
    await commentOpenedBlockers(ports, ticket, routed);
  }
  if (routed !== undefined && hasBlockingDiscovery(routed.routing)) {
    const { worked } = options ?? {};
    if (worked !== undefined) {
      await retireSalvage(ports, worked.checkout, worked.salvages, ticket, worked.run.branch);
    }
    return {
      blocked: await discoveryBlockedOutcome(
        ports,
        ticket,
        routed,
        outcome.tokensUsed,
        outcome.transcript,
        worked !== undefined ? { checkout: worked.checkout, run: worked.run } : undefined,
        options?.cutOff,
        options?.output,
      ),
    };
  }
  return { routed };
}

/**
 * Routes a cut-off run's discoveries, or blocks on them — the one place the
 * convention is spelled out, routed through the same blocking check as the
 * run's own gave-up and otherwise-successful paths call `routeOrBlock` for:
 * a correction or prerequisite the run filed is no less true for the
 * provider having cut it off. Still carries its cut-off, so the invocation
 * stands down over it exactly as it would without the discovery. `worked`
 * names the branch an implementation run left, as `routeOrBlock`'s own does;
 * a review, apply-review, rebase or spec review run never creates one, so
 * its own calls leave it out. `toCutOffOutcome` builds `run`'s own cut-off
 * outcome once routing clears it to go ahead — async, since an
 * implementation run's still needs its branch's discard decided first.
 */
async function routeCutOffDiscoveriesOrBlock<Run extends CutOffRun>(
  ports: MorningLoopPorts,
  ticket: Ticket,
  run: Run,
  toCutOffOutcome: (run: Run) => CutOff | Promise<CutOff>,
  worked?: WorkedBranch & { salvages: Salvages },
): Promise<CutOff | DiscoveryBlocked> {
  const routing = await routeOrBlock(ports, ticket, run, {
    ...(worked !== undefined && { worked }),
    cutOff: discoveryBlockedCutOff(run),
    // Only an implementation run names a `worked` branch, and only its own
    // ticket can stay ready-for-agent.
    ...(worked !== undefined && { ownTicketStaysReady: true }),
  });
  if ("blocked" in routing) {
    return routing.blocked;
  }
  return withDiscoveries(await toCutOffOutcome(run), routing.routed);
}

/**
 * Discards `ticket`'s previously salvaged branch, if it names one other than
 * `keeping` — the branch the run just ending left, salvaged, discarded, or
 * handed over. Every write to a salvage record replaces or clears the branch
 * named there. A run that resumes on its ticket's salvage keeps `keeping` and
 * the record's own branch the same, and this discards nothing; a run that
 * could not resume it — started fresh, or the salvage itself gave up —
 * leaves the record's old branch unreachable by name, so it would otherwise
 * sit in the checkout forever: see CONTEXT.md's "Salvage".
 *
 * Best-effort and never throws, like `discardBranch`: a branch git refuses to
 * delete here is not worth costing the ticket its outcome over.
 */
async function discardStaleSalvage(
  ports: MorningLoopPorts,
  checkout: Checkout,
  salvages: Salvages,
  ticket: Ticket,
  keeping: Branch,
): Promise<void> {
  const stale = salvages.get(ticket)?.branch;
  if (stale === undefined || stale === keeping) {
    return;
  }
  try {
    await ports.repoHost.discardBranch(checkout, stale);
  } catch {
    // Best-effort cleanup of a branch nothing names any more: see above.
  }
}

/**
 * Retires `ticket`'s salvage record for a run ending that leaves nothing to
 * resume: `discardStaleSalvage`'s own discard of the branch it names, if any,
 * followed by clearing the record itself — the two always happen together,
 * since an ending that discards a stale salvage this way never has one worth
 * keeping either.
 */
async function retireSalvage(
  ports: MorningLoopPorts,
  checkout: Checkout,
  salvages: Salvages,
  ticket: Ticket,
  keeping: Branch,
): Promise<void> {
  await discardStaleSalvage(ports, checkout, salvages, ticket, keeping);
  salvages.clear(ticket);
}

/** What `runInSandbox` came back with, before its caller reads what kind of outcome it was. */
interface SandboxResult<Outcome> {
  kind: "ran";
  outcome: Outcome;
  checkout: Checkout;
}

/**
 * What `runInSandbox` hands a run's request beside the checkout, to spread
 * into it: the image `Sandbox.prepare` resolved, so the run starts in that tag
 * rather than resolving again; the project's declared read-only mounts; and
 * the open issues already discovered against the ticket its discoveries land
 * on — absent, rather than empty, where there are none.
 */
type PreparedRequestParts = {
  image: ImageTag;
  mounts?: readonly ReadOnlyMount[];
  discovered?: readonly DiscoveredTicketSummary[];
};

/**
 * The request field naming `project`'s own run credential, for an
 * implementation, apply-review or rebase run to carry: nothing for a project
 * whose registry names none, whose runs carry the account-wide one.
 */
function credentialParts(project: RegisteredProject): { projectCredential?: ProjectCredential } {
  return project.credential === undefined ? {} : { projectCredential: project.credential };
}

/**
 * The one step an implementation run and a review share: make the throwaway
 * clone, run the sandbox, and record what it cost against the project —
 * before either kind goes on to read what its own outcome came back as.
 *
 * The checkout comes from the repo host rather than from anything the loop
 * remembers, so a project whose clone has gone missing heals on the way into
 * the run instead of failing the morning.
 *
 * The ways a run ends badly are told apart by where they surface: the sandbox
 * port rejects only when it could not set itself up or start the agent, and
 * reports everything past that point as a result — an agent that gave up
 * carries the `"gave-up"` variant, and a sandbox that failed once the agent
 * had already run carries `"sandbox-failed"`, still spending what `outcome`
 * carries below.
 *
 * Narrates the container it starts, naming `spendCeiling`, and the run it
 * ends, naming what `outcome` spent — the two announcements every kind of
 * run shares, whatever it goes on to make of its own result.
 *
 * Records the run on the invocation's own journal entry the moment
 * `sandboxCall` reports its transcript directory — CONTEXT.md's "Run in
 * progress", what `status` names — and clears it, in a `finally`, once
 * `sandboxCall` settles, whatever it came to: a run that never got as far as
 * recording itself clears as a no-op, per `InvocationState.recordRunEnded`.
 * Recording and clearing each log their own failure rather than raising it,
 * so a journal write this loop does not otherwise depend on can never take
 * the process down or change what the run itself comes to.
 *
 * Opens the ticket's own run span at the same moment, and closes it in the
 * same `finally` — CONTEXT.md's "Run span" — durable where the journal
 * entry above is not: a review or an apply-review run started days after
 * this one ended can still read when it began.
 */
async function runInSandbox<Outcome extends { tokensUsed: TokenCount }>(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: Ticket,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
  invocation: RunRecording,
  sandboxCall: (
    checkout: Checkout,
    onStarted: OnRunStarted,
    parts: PreparedRequestParts,
    onProgress: OnRunProgress,
  ) => Promise<Outcome>,
): Promise<SandboxResult<Outcome> | Failed> {
  const { repo, mounts } = project;
  const size = declaredSize(ticket);
  let checkout: Checkout;
  try {
    checkout = await ports.repoHost.clone(repo);
  } catch (error: unknown) {
    // The clone never happened, so no container was ever announced started
    // — there is nothing for `run-ended` to close out.
    return infrastructureFailure(error);
  }
  let image: ImageTag;
  try {
    image = await ports.sandbox.prepare(checkout);
  } catch (error: unknown) {
    // A refused image build is a run that never reached a container, so
    // nothing was announced started and `run-ended` has nothing to close.
    return infrastructureFailure(error);
  }
  // Announced once the checkout is ready and the project's image is
  // resolved, so the container is genuinely about to start — before
  // `sandboxCall`, never after.
  notify(ports.progress, {
    kind: "container-started",
    ticket,
    spendCeiling,
    checkout,
  });
  // Set only once `onStarted` actually fires, so the `finally` below can
  // tell a run that opened its own span apart from one that never reached
  // the sandbox — a clone or a checkout failure, say.
  let openedAt: Date | undefined;
  const onStarted = ({ transcriptDirectory }: RunStarted): void => {
    const startedAt = ports.clock.now();
    openedAt = startedAt;
    void invocation
      .recordRunStarted({
        kind: ticketKind(ticket),
        repo,
        number: ticket.number,
        startedAt,
        transcriptDirectory,
        ...(ticket.pullRequest !== undefined && {
          pullRequest: ticket.pullRequest.url,
        }),
      })
      .catch((error: unknown) => {
        console.warn(
          `Could not record the run started for ${repo} #${ticket.number}: ${errorMessage(error)}`,
        );
      });
    void invocation
      .recordRunSpanStarted({ repo, number: ticket.number }, startedAt)
      .catch((error: unknown) => {
        console.warn(
          `Could not record the run span started for ${repo} #${ticket.number}: ${errorMessage(error)}`,
        );
      });
  };
  // One journal write per event the agent streams, each failure warned about
  // and let go: progress is a convenience for `status`, never worth a run.
  const onProgress: OnRunProgress = (progress) => {
    void invocation.recordRunProgress(repo, ticket.number, progress).catch((error: unknown) => {
      console.warn(
        `Could not record the progress of ${repo} #${ticket.number}: ${errorMessage(error)}`,
      );
    });
  };
  try {
    let outcome: Outcome;
    try {
      const discovered = await priorDiscoveriesFor(ports.tracker, ticket);
      outcome = await sandboxCall(
        checkout,
        onStarted,
        {
          image,
          ...(mounts !== undefined && { mounts }),
          ...(discovered.length > 0 && { discovered }),
        },
        onProgress,
      );
    } catch (error: unknown) {
      // Nothing comes back from a rejected run — no branch, no output, and no
      // token count — so there is nothing to record against the project, and no
      // branch to discard. The sandbox rejects only when it could not set
      // itself up or start the agent, before any of that existed to lose: a
      // failure once the agent has already run comes back as a result instead
      // (`RunOutcome`'s `"sandbox-failed"` case), carrying its spend, so it
      // reaches `recordRun` below like any other.
      //
      // The container this started was announced, so it is announced ended
      // too — with nothing spent, matching what actually came back — rather
      // than leaving a terminal adapter believing it is still running.
      notify(ports.progress, {
        kind: "run-ended",
        ticket,
        tokensUsed: tokenCount(0),
      });
      return infrastructureFailure(error);
    }
    notify(ports.progress, {
      kind: "run-ended",
      ticket,
      tokensUsed: outcome.tokensUsed,
    });

    invocation.recordRunCost(repo, {
      at: ports.clock.now(),
      tokensUsed: outcome.tokensUsed,
      kind: ticketKind(ticket),
      repo,
      number: ticket.number,
      ...(size !== undefined && { size }),
      ...(model !== undefined && { model: model.name }),
    });

    return { kind: "ran", outcome, checkout };
  } finally {
    // Cleared last, and never let to change what this run comes to: a
    // failed clear would otherwise replace the sandbox's own error, or skip
    // `recordRunCost` on the path that already returned successfully.
    await invocation.recordRunEnded(repo, ticket.number).catch((error: unknown) => {
      console.warn(
        `Could not clear the run in progress for ${repo} #${ticket.number}: ${errorMessage(error)}`,
      );
    });
    // Closed rather than cleared: unlike the run in progress above, the span
    // survives this run for good — see CONTEXT.md's "Run span". Skipped
    // when `onStarted` never fired, so a clone or a checkout failure that
    // never reached the sandbox never touches a span it did not open —
    // `openedAt` also lets `recordRunSpanEnded` itself refuse to close a
    // span some other run opened.
    if (openedAt !== undefined) {
      await invocation
        .recordRunSpanEnded({ repo, number: ticket.number }, openedAt, ports.clock.now())
        .catch((error: unknown) => {
          console.warn(
            `Could not close the run span for ${repo} #${ticket.number}: ${errorMessage(error)}`,
          );
        });
    }
  }
}

/** A checkout or a sandbox that could not do its part, as the iteration it comes to. */
function infrastructureFailure(error: unknown): Failed {
  return {
    kind: "failed",
    failure: { kind: "infrastructure", reason: errorMessage(error) },
  };
}

/**
 * `{ mountsWritable: true }` when `ticket` carries a `live-write` grant the
 * gate accepts as of now — the instant its run is about to start — and its
 * project declares mounts for it to apply to; nothing otherwise. The same
 * gate as `turboable`'s, so a grant a run made inside a run span counts only
 * with the developer's own grant record. A timeline that cannot be read is no
 * grant: the mounts stay read-only.
 */
async function liveWriteGranted(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: Ticket,
  invocation: RunRecording,
): Promise<{ mountsWritable?: true }> {
  if (project.mounts === undefined || project.mounts.length === 0) {
    return {};
  }
  try {
    const consent = await ports.tracker.wasGrantedAt(
      LIVE_WRITE_LABEL,
      ticket,
      ports.clock.now(),
      invocation.runSpans(),
      await invocation.grants(),
    );
    return consent.consented ? { mountsWritable: true } : {};
  } catch (error: unknown) {
    console.warn(
      `Could not read ${ticketReference(ticket)}'s ${LIVE_WRITE_LABEL} grant, so its mounts stay read-only: ${errorMessage(error)}`,
    );
    return {};
  }
}

/**
 * An implementation run: works `selection`'s ticket in the sandbox, held to
 * `spendCeiling` and started on `model` — or, given none, on whatever model
 * the sandbox image itself is pinned to, which can never come back refused.
 *
 * `salvageBranch`, when the ticket carries a salvage record, is passed
 * through to the request unchanged — the sandbox resumes the run on it
 * rather than a fresh branch, per CONTEXT.md's "Salvage".
 */
async function attemptRun(
  ports: MorningLoopPorts,
  selection: Selection,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
  salvageBranch: Branch | undefined,
): Promise<SandboxResult<RunOutcome> | Failed> {
  const { ticket } = selection;
  const { project } = selection;
  const writable = await liveWriteGranted(ports, project, ticket, invocation);

  return runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // Built as two distinct calls rather than one call with `model` spread in
    // conditionally: `Sandbox.run` is overloaded on whether `model` is
    // present precisely so that a run given none can never come back with a
    // model refusal, and only a call whose own argument is plainly one shape
    // or the other resolves to the right overload.
    model === undefined
      ? ports.sandbox.run(
          {
            ticket,
            checkout,
            spendCeiling,
            ...parts,
            ...writable,
            ...credentialParts(project),
            onProgress,
            ...(salvageBranch !== undefined && { salvageBranch }),
          },
          onStarted,
        )
      : ports.sandbox.run(
          {
            ticket,
            checkout,
            spendCeiling,
            ...modelParts(model),
            ...parts,
            ...writable,
            ...credentialParts(project),
            onProgress,
            ...(salvageBranch !== undefined && { salvageBranch }),
          },
          onStarted,
        ),
  );
}

/**
 * Checked before anything else a pull request ticket's iteration would
 * otherwise do: whether `ticket`'s own pull request is already merged or
 * closed, and if so, closes it with `close` and returns the outcome.
 * `close` is the ticket kind's own close call — `closeReviewTicket`,
 * `closeApplyReviewTicket` or `closeRebaseTicket` — already bound to
 * `ticket`, since each answers to its own port method.
 *
 * Undefined when the pull request is still open, which every ticket's
 * iteration then handles as it always has. A repo host that could not answer
 * is an infrastructure failure, read the same way here as anywhere else a
 * run never got to start; a close that then fails is reported on the
 * iteration instead, the ticket left open — still ready-for-agent, due to
 * come round again.
 */
async function resolvedPullRequestOutcome(
  ports: MorningLoopPorts,
  ticket: PullRequestTicket,
  close: (comment: string) => Promise<void>,
): Promise<PullRequestResolved | Failed | undefined> {
  let state: PullRequestState;
  try {
    state = await ports.repoHost.pullRequestState(ticket.pullRequest.url);
  } catch (error: unknown) {
    return infrastructureFailure(error);
  }
  if (state === "open") {
    return undefined;
  }
  try {
    await close(pullRequestResolvedComment(ticket.pullRequest.url, state));
    return { kind: "pull-request-resolved", resolution: state };
  } catch (error: unknown) {
    return {
      kind: "pull-request-resolved",
      resolution: state,
      notClosed: { kind: "close-failed", error: errorMessage(error) },
    };
  }
}

/**
 * Labels `pullRequest` with `label`, once its ticket's close has been tried
 * (and, where it threw, re-read). The fields returned fold straight into
 * `Reviewed` or `AppliedReview`: empty on success, `notLabelled` naming the
 * error otherwise.
 *
 * Never throws: a refused label is reported rather than raised, since it is
 * a late step and the ticket's own outcome is what matters. `summary.ts` renders
 * `notLabelled` to the developer.
 */
async function labelClosedPullRequest(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
  label: PullRequestLabel,
): Promise<{ notLabelled?: NotLabelled }> {
  try {
    await ports.repoHost.labelPullRequest(pullRequest, label);
    return {};
  } catch (error: unknown) {
    return { notLabelled: { error: errorMessage(error) } };
  }
}

/**
 * Posts `APPLY_REVIEW_COMMENT` on `pullRequest`, once a turbo project's
 * review ticket has already closed — CONTEXT.md's "Turbo", ADR 0006. The
 * fields returned fold straight into `Reviewed`: empty on success,
 * `notCommented` naming the error otherwise.
 *
 * Never throws, same as `labelClosedPullRequest`: best effort, tried whether
 * or not the label itself landed, since the ticket having closed is what
 * matters. `summary.ts` renders `notCommented` to the developer.
 */
async function postTurboComment(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
): Promise<{ notCommented?: NotCommented }> {
  try {
    await ports.repoHost.postComment(pullRequest, APPLY_REVIEW_COMMENT);
    return {};
  } catch (error: unknown) {
    return { notCommented: { error: errorMessage(error) } };
  }
}

/**
 * Marks `pullRequest` ready for review, once a clean review's ticket has
 * already closed — CONTEXT.md's "Clean review". The fields returned fold
 * straight into `Reviewed`: empty on success, `notReadied` naming the error
 * otherwise.
 *
 * Only on green checks (`readyOnGreen`): `readyHeld` says the pull request
 * was left a draft instead. Red checks get the one automatic retry a red
 * apply-review finish gets (`queueChecksRetry`), under `implementation`, the
 * review ticket's parent read before it closed: `readyHeld.retry` says how it
 * came out. A retry that could not be queued — that ticket not found, or a
 * read or write failing — is `notRetried`, never `notReadied`.
 *
 * Never throws, same as `labelClosedPullRequest`: best effort, since the
 * ticket having closed is what matters. `summary.ts` renders `notReadied` and
 * `notRetried` to the developer.
 */
async function markCleanReviewReady(
  ports: MorningLoopPorts,
  invocation: Pick<RunRecording, "deferReady">,
  pullRequest: PullRequestUrl,
  implementation: Ticket | undefined,
  reviewTicket: ReviewTicket,
): Promise<{ notReadied?: NotReadied; readyHeld?: ReadyHold; notRetried?: NotRetried }> {
  let held: ReadyHold | undefined;
  try {
    held = await readyOnGreen(ports, invocation, pullRequest);
  } catch (error: unknown) {
    return { notReadied: { error: errorMessage(error) } };
  }
  if (held?.kind !== "checks-failing") {
    return held === undefined ? {} : { readyHeld: held };
  }
  // Kept apart from `notReadied`: the ready-mark was never refused, the
  // retry could not be queued, and the developer is told to fix red checks.
  try {
    const retry = await queueChecksRetry(ports, pullRequest, held.head, async () => implementation);
    if (retry === undefined) {
      throw new Error(`the implementation ticket of ${ticketReference(reviewTicket)} was not found`);
    }
    if (retry.kind === "exhausted") {
      await markChecksHandedBack(ports, pullRequest);
    }
    return { readyHeld: { ...held, retry } };
  } catch (error: unknown) {
    return { readyHeld: held, notRetried: { error: errorMessage(error) } };
  }
}

/**
 * A review ticket's own run: the reviewer examines the pull request the
 * ticket names and posts its findings, or a clean review with none —
 * CONTEXT.md's "Clean review" — there itself, in a container with no write
 * access to its clone. The loop's only remaining part is closing the ticket
 * once that finished, then labelling its pull request `reviewed`, and either
 * marking it ready for review, for a clean review, or, for a turbo project
 * (CONTEXT.md's "Turbo", ADR 0006), posting `/apply-review` on it as the
 * developer would have typed — a review that posted needs nobody to close
 * it, mark it ready, or act on it, by hand.
 *
 * Closing rests on the pull request actually carrying a posted review, not on
 * the sandbox process merely exiting clean: an agent can run the review skill
 * fine and still fail its own last step, submitting the review, and a ticket
 * closed on process success alone would tell the developer a review happened
 * when nothing was ever posted. Either way nothing did — an agent that gave
 * up, or a clean exit that posted nothing — the ticket is handed back, as an
 * implementation ticket's is. A review posted with no finding on it is not
 * this: it is a clean review, which closes the ticket exactly as one with
 * findings does.
 *
 * A pull request already merged or closed by the time the iteration starts is
 * checked for first, before any of that: there is nothing left to review, so
 * the ticket is closed with a comment naming which, and no run starts.
 *
 * A checkout or a sandbox that could not do its part is an infrastructure
 * failure here exactly as for an implementation run: reported, the ticket left
 * as it was, and the invocation carries on. A check, a close, a label, a
 * ready-mark or a turbo comment that fails after the review ran is reported
 * on the iteration, never raised — the ready-mark and the turbo comment are
 * each tried whether or not the label landed, since it is the ticket having
 * closed that matters, but neither is ever tried when closing itself failed.
 *
 * On a turbo project, a clean review runs the same merge gate an apply-review
 * ticket's own finish does, once, right after its ticket has closed —
 * `CONTEXT.md`'s "Turboable", ADR 0009: same turboable-timeline check against
 * its implementation ticket, same mergeable-and-green checks, same
 * merge-or-`ready-for-human` outcome. A review with findings never gets
 * it directly: turbo posts `/apply-review` instead, and the gate fires after
 * that ticket's own finish.
 */
async function runReview(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: ReviewTicket,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
  turbo: boolean,
): Promise<
  | Reviewed
  | LimitRefused
  | ProviderFailed
  | BudgetExhausted
  | Failed
  | PullRequestResolved
  | DiscoveryBlocked
> {
  const resolved = await resolvedPullRequestOutcome(ports, ticket, (comment) =>
    ports.tracker.closeReviewTicket(ticket, comment),
  );
  if (resolved !== undefined) {
    return resolved;
  }

  // Taken before the failing-check threads are posted, so they count as
  // findings: a red check on an otherwise clean review still needs an
  // apply-review run to work its thread.
  const startedAt = ports.clock.now();

  // Before the reviewer starts, so the apply-review run that follows works a
  // red check like any finding; the reviewing agent itself never reads checks.
  try {
    const head = await ports.repoHost.readPullRequestHead(ticket.pullRequest.url);
    await postFailingCheckThreads(ports.repoHost, ports.clock, ticket.pullRequest.url, head);
  } catch (error: unknown) {
    return infrastructureFailure(error);
  }

  // Used only if the review turns out clean, for the red-checks retry and,
  // on a turbo project, the merge gate; a review with findings never reads
  // it, but the lookup runs all the same, on a project that is not turbo too:
  // one extra `listOpenIssues` per review, unlike `mergeGateContextFor`'s
  // own turbo-only lookup. Read while the ticket is still open: its close
  // takes it, and its parent, out of the backlog the lookup reads. Caught
  // by `implementationTicketOrUndefined`.
  const implementation = await implementationTicketOrUndefined(ports, ticket);
  const mergeGateContext = turbo ? mergeGateContextOf(implementation, invocation, project) : undefined;

  const result = await runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // As `attemptRun`: two distinct calls so each resolves the `Sandbox.review`
    // overload that actually matches, rather than one call TypeScript could
    // not resolve to either.
    model === undefined
      ? ports.sandbox.review({ ticket, checkout, spendCeiling, ...parts, onProgress }, onStarted)
      : ports.sandbox.review(
          { ticket, checkout, spendCeiling, ...modelParts(model), ...parts, onProgress },
          onStarted,
        ),
  );
  if (result.kind === "failed") {
    return result;
  }
  const { outcome: review } = result;

  if (review.kind === "limit-refused" || review.kind === "provider-failed") {
    return routeCutOffDiscoveriesOrBlock(ports, ticket, review, cutOffReviewOutcome);
  }
  if (review.kind === "budget-exhausted") {
    return budgetExhaustedReviewOutcome(review);
  }
  // Handed back rather than left to come round again, as an implementation
  // ticket's is: every later morning would refuse the same model the same way.
  if (review.kind === "model-refused") {
    return handModelRefusedBack(ports, ticket, review.refusal, review.tokensUsed, review.transcript);
  }

  // Routed before either of the run's own endings is decided: a blocking
  // discovery replaces both the gave-up and the found-nothing-posted path
  // below, per CONTEXT.md's "Discovery" and "Hand back".
  const routing = await routeOrBlock(ports, ticket, review);
  if ("blocked" in routing) {
    return routing.blocked;
  }
  const { routed } = routing;

  if (review.kind === "gave-up") {
    return withDiscoveries(await handReviewBack(ports, ticket, review, review.reason), routed);
  }

  let findings: boolean;
  let clean: boolean;
  try {
    findings = await ports.repoHost.hasReviewFindings(
      ticket.pullRequest.url,
      startedAt,
    );
    // A clean review — CONTEXT.md's "Clean review" — is only worth asking
    // about once findings themselves come up empty: a finding is itself
    // proof a review was posted, and asking again would be a second `gh`
    // round trip for an answer already known.
    clean = !findings &&
      (await ports.repoHost.hasPostedReview(ticket.pullRequest.url, startedAt));
  } catch (error: unknown) {
    const checkFailed: Reviewed = {
      kind: "reviewed",
      review,
      tokensUsed: review.tokensUsed,
      notClosed: { kind: "check-failed", error: errorMessage(error) },
    };
    return withDiscoveries(checkFailed, routed);
  }
  if (!findings && !clean) {
    return withDiscoveries(
      await handReviewBack(
        ports,
        ticket,
        review,
        `the agent ran but posted nothing to ${ticket.pullRequest.url}`,
      ),
      routed,
    );
  }

  try {
    await ports.tracker.closeReviewTicket(ticket);
  } catch (error: unknown) {
    const closeFailed: Reviewed = {
      kind: "reviewed",
      review,
      tokensUsed: review.tokensUsed,
      clean,
      notClosed: { kind: "close-failed", error: errorMessage(error) },
    };
    return withDiscoveries(closeFailed, routed);
  }
  const labelled = await labelClosedPullRequest(
    ports,
    ticket.pullRequest.url,
    REVIEWED_LABEL,
  );
  // A clean review has nothing on it for the developer to apply, turbo or
  // not — CONTEXT.md's "Clean review" — so it is marked ready for review
  // instead of getting `APPLY_REVIEW_COMMENT`.
  const readied = clean
    ? await markCleanReviewReady(ports, invocation, ticket.pullRequest.url, implementation, ticket)
    : {};
  const commented = turbo && !clean
    ? await postTurboComment(ports, ticket.pullRequest.url)
    : {};
  // A clean review is the other place, besides an apply-review ticket's own
  // finish, the merge gate ever fires — CONTEXT.md's "Turboable", ADR 0009.
  // A review with findings reaches turbo's own comment above instead, and
  // gets the gate only once its apply-review ticket later finishes. Never
  // asked when the ready-mark itself failed: the ticket has already closed
  // by then, so nothing will come back to run the gate later, and the pull
  // request is left a draft, without `ready-for-human` — `notReadied`'s own
  // note is what tells the developer to mark it ready and take it from
  // there by hand. A draft held on its checks asks the gate with the checks
  // the ready-mark read: failing ones are left for the developer, running
  // ones recorded pending beside the ready-mark, never attempted on a draft.
  // A queued retry takes the gate's place: its own finish fires it.
  const merge = mergeGateContext !== undefined && clean && readied.notReadied === undefined && !retryQueued(readied.readyHeld)
    ? await mergeGate(ports, ticket, mergeGateContext, heldChecks(readied.readyHeld))
    : undefined;
  const reviewed: Reviewed = {
    kind: "reviewed",
    review,
    tokensUsed: review.tokensUsed,
    clean,
    ...labelled,
    ...readied,
    ...commented,
    ...(merge !== undefined && { merge }),
  };
  return withDiscoveries(reviewed, routed);
}

/**
 * Hands back a review that left no findings on its pull request, or a spec
 * review that gave up, as an agent that gave up. Shared by both: neither has
 * anywhere else its findings could have gone.
 */
async function handReviewBack(
  ports: MorningLoopPorts,
  ticket: ReviewTicket | SpecReviewTicket | UxReviewTicket | DesignReviewTicket,
  review: ReviewFinished | ReviewGaveUp,
  reason: string,
): Promise<Failed> {
  const failure: GaveUp = { kind: "gave-up", reason };
  const handedBack = await handBack(ports, ticket, {
    ...failure,
    ticketKind: ticketKind(ticket),
    output: review.output,
    ...transcriptField(review.transcript),
  });
  return {
    kind: "failed",
    tokensUsed: review.tokensUsed,
    ...(review.transcript !== undefined && { transcript: review.transcript }),
    failure,
    handedBack,
  };
}

/**
 * A spec review ticket's own run: the agent reviews the whole repository
 * against the supertask it names, and reports what it found. There is no
 * pull request to post that report to, so the loop's only remaining part is
 * handing the ticket back with the report as its own comment — always,
 * whether the run finished or gave up, since a spec review never closes its
 * ticket the way a review, apply-review or rebase ticket's own success does:
 * per CONTEXT.md's "Spec review ticket", it ends in hand-back like every
 * other kind.
 *
 * Unlike `runReview`, there is no pull request to check already resolved, and
 * no posted-findings check to make: the run's own output is the whole of its
 * findings, whatever it is. Its discoveries are routed exactly as a review's
 * are, per CONTEXT.md's "Discovery" — against the supertask this ticket
 * reviews rather than against the ticket itself — and a correction or a
 * prerequisite among them hands the ticket back discovery-blocked rather
 * than as a finished spec review, the same way a blocking discovery replaces
 * a review's own success.
 *
 * A checkout or a sandbox that could not do its part is an infrastructure
 * failure here exactly as for an implementation run: reported, the ticket
 * left as it was, and the invocation carries on.
 */
async function runSpecReview(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: SpecReviewTicket,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
): Promise<ReportedReviewEnding> {
  const result = await runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // As `attemptRun`: two distinct calls so each resolves the
    // `Sandbox.specReview` overload that actually matches.
    model === undefined
      ? ports.sandbox.specReview({ ticket, checkout, spendCeiling, ...parts, onProgress }, onStarted)
      : ports.sandbox.specReview(
          { ticket, checkout, spendCeiling, ...modelParts(model), ...parts, onProgress },
          onStarted,
        ),
  );
  return endReportedReview(ports, ticket, result);
}

/**
 * A ux review ticket's own run, ended as a spec review's is: the agent drives
 * the project's app in a browser and reports what it found, and the loop
 * hands the ticket back with that report as its comment — see
 * `runSpecReview`, whose ending it shares, and CONTEXT.md's "UX review
 * ticket". Its discoveries are routed against the ticket itself, as an
 * implementation ticket's are: it names no supertask to file them on.
 */
async function runUxReview(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: UxReviewTicket,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
): Promise<ReportedReviewEnding> {
  const result = await runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // As `attemptRun`: two distinct calls so each resolves the
    // `Sandbox.uxReview` overload that actually matches.
    model === undefined
      ? ports.sandbox.uxReview({ ticket, checkout, spendCeiling, ...parts, onProgress }, onStarted)
      : ports.sandbox.uxReview(
          { ticket, checkout, spendCeiling, ...modelParts(model), ...parts, onProgress },
          onStarted,
        ),
  );
  return endReportedReview(ports, ticket, result);
}

/**
 * A design review ticket's own run, ended as a ux review's is: the agent drives
 * the project's app in a browser and reports its judgement of the visual design,
 * and the loop hands the ticket back with that report as its comment — see
 * `runUxReview`, whose ending it shares, and CONTEXT.md's "Design review
 * ticket".
 */
async function runDesignReview(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: DesignReviewTicket,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
): Promise<ReportedReviewEnding> {
  const result = await runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // As `attemptRun`: two distinct calls so each resolves the
    // `Sandbox.designReview` overload that actually matches.
    model === undefined
      ? ports.sandbox.designReview({ ticket, checkout, spendCeiling, ...parts, onProgress }, onStarted)
      : ports.sandbox.designReview(
          { ticket, checkout, spendCeiling, ...modelParts(model), ...parts, onProgress },
          onStarted,
        ),
  );
  return endReportedReview(ports, ticket, result);
}

/** What a spec review, ux review or design review iteration can end as. */
type ReportedReviewEnding =
  | SpecReviewed
  | UxReviewed
  | DesignReviewed
  | LimitRefused
  | ProviderFailed
  | BudgetExhausted
  | Failed
  | DiscoveryBlocked;

/**
 * Everything `runSpecReview`, `runUxReview` and `runDesignReview` share once the sandbox has
 * answered: refusals and cut-offs as a review's are, a blocking discovery
 * replacing the ending, and otherwise the hand-back — always, finished or
 * gave up — with the run's own report as the ticket's comment.
 */
async function endReportedReview(
  ports: MorningLoopPorts,
  ticket: SpecReviewTicket | UxReviewTicket | DesignReviewTicket,
  result: SandboxResult<ReviewOutcome> | Failed,
): Promise<ReportedReviewEnding> {
  if (result.kind === "failed") {
    return result;
  }
  const { outcome: review } = result;

  if (review.kind === "limit-refused" || review.kind === "provider-failed") {
    return routeCutOffDiscoveriesOrBlock(ports, ticket, review, cutOffReviewOutcome);
  }
  if (review.kind === "budget-exhausted") {
    return budgetExhaustedReviewOutcome(review);
  }
  // Handed back rather than left to come round again, as a review's is: every
  // later morning would refuse the same model the same way.
  if (review.kind === "model-refused") {
    return handModelRefusedBack(ports, ticket, review.refusal, review.tokensUsed, review.transcript);
  }

  // Routed before either of the run's own endings is decided: a blocking
  // discovery replaces both the gave-up and the finished path below, per
  // CONTEXT.md's "Discovery" and "Hand back". `review.output` is passed
  // through so a blocking discovery does not throw the rest of the report
  // away: a spec review has nowhere else to post it.
  const routing = await routeOrBlock(ports, ticket, review, { output: review.output });
  if ("blocked" in routing) {
    return routing.blocked;
  }
  const { routed } = routing;

  if (review.kind === "gave-up") {
    return withDiscoveries(await handReviewBack(ports, ticket, review, review.reason), routed);
  }

  const finished = {
    output: review.output,
    ...transcriptField(review.transcript),
  };
  const reported = {
    review,
    tokensUsed: review.tokensUsed,
  };
  // A ux or design review ends in the same fields, whichever it is.
  const filing = async (
    kind: "ux-review-finished" | "design-review-finished",
  ): Promise<{ handedBack: HandBackRecord; filed?: Ticket[] }> => {
    const { handedBack, filed } = await fileReviewFindings(ports, ticket, { kind, ...finished });
    return { handedBack, ...(filed !== undefined && { filed }) };
  };
  if (isUxReviewTicket(ticket)) {
    const uxReviewed: UxReviewed = { kind: "ux-reviewed", ...reported, ...(await filing("ux-review-finished")) };
    return withDiscoveries(uxReviewed, routed);
  }
  if (isDesignReviewTicket(ticket)) {
    const designReviewed: DesignReviewed = { kind: "design-reviewed", ...reported, ...(await filing("design-review-finished")) };
    return withDiscoveries(designReviewed, routed);
  }
  const handedBack = await handBack(ports, ticket, { kind: "spec-review-finished", ...finished });
  await announceSupertask(ports, ticket, review.announcement);
  const specReviewed: SpecReviewed = { kind: "spec-reviewed", ...reported, handedBack };
  return withDiscoveries(specReviewed, routed);
}

/**
 * Posts `announcement` on the supertask `ticket` reviews, opened by the
 * announcement marker, unless the supertask already carries one. A spec
 * review is required to give one and its ticket is never re-run, so an
 * announcement that cannot reach the supertask — none given, the supertask
 * not found, the tracker failing — is left as a comment on the spec review
 * ticket instead, with the reason, for the developer to post by hand. Best
 * effort throughout: the review is already handed back, so nothing here fails
 * the run.
 */
async function announceSupertask(
  ports: MorningLoopPorts,
  ticket: SpecReviewTicket,
  announcement: Announcement | undefined,
): Promise<void> {
  let unposted: string;
  if (announcement === undefined) {
    unposted = "the review gave no valid announcement";
  } else {
    try {
      const supertask = parentTicketIn(await ports.tracker.listOpenIssues(ticket.repo), ticket);
      if (supertask === undefined) {
        unposted = "its supertask was not found among the open issues";
      } else {
        if (!(await ports.tracker.hasAnnouncementComment(supertask))) {
          await ports.tracker.comment(supertask, announcementComment(announcement));
        }
        return;
      }
    } catch (error) {
      unposted = `the tracker failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  try {
    await ports.tracker.comment(
      ticket,
      `The supertask's announcement was not posted: ${unposted}.${
        announcement === undefined ? "" : `\n\n${announcementComment(announcement)}`
      }`,
    );
  } catch {
    // Nowhere left to report it.
  }
}

/**
 * An apply-review ticket's own run: the agent answers every open thread on the
 * pull request the ticket names, pushing and replying itself from a clone on
 * that pull request's branch. What it did is read back from the repo host,
 * never taken from the agent's say-so: the ticket closes, and the pull request
 * is marked ready for review, only once no thread is left unanswered.
 *
 * A pull request with no open thread when the iteration starts has nothing to
 * apply, so no run is started: the ticket closes and the pull request is
 * marked ready all the same. The pull request is marked ready before the
 * ticket closes, so a ticket left open by a pull request that would not be
 * marked comes round again and finds nothing to apply.
 *
 * An agent that gave up — a push the repo host rejected included — or a run
 * that left a thread unanswered is handed back, the pull request left a
 * draft. A repo host or sandbox that could not do its part before the agent
 * started is an infrastructure failure, and a limit or model refusal reads as
 * for a review. A read, mark, close or label that fails after the run is
 * reported on the iteration, never raised.
 *
 * A pull request already merged or closed by the time the iteration starts is
 * checked for before any of that: its branch is commonly gone with it, which
 * is what made a run started on one fail checkout every time. The ticket is
 * closed with a comment naming which, and no run starts.
 *
 * On a turbo project, a ticket that closes runs one more check, the merge
 * gate: per `CONTEXT.md`'s "Turboable" and ADR 0009: whether its implementation
 * ticket carried `turboable` before that ticket's own run started, and, only
 * then, whether the pull request is mergeable and green. See
 * `finishApplyReview`.
 */

/**
 * What `finishApplyReview` and `runReview` need to run the merge gate, built
 * once by their own callers before the ticket closes: `implementation`,
 * resolved while it was still open, and `invocation`, read for its run spans
 * and grant records, and used to consume the ticket's grant.
 * Absent on a project that is not turbo — the merge gate never asks there.
 */
interface MergeGateContext {
  implementation: Ticket | undefined;
  invocation: Pick<RunRecording, "runSpans" | "grants" | "consumeGrant" | "deferMerge">;
  /**
   * Set on the manager's own repo: its pull requests become host code, so the
   * `turboable` label counts only with a grant record (ADR 0009).
   */
  requireGrantRecord?: true;
}

/**
 * Builds `MergeGateContext` for `ticket`, resolved here, before the ticket
 * itself is ever closed: `listOpenIssues` only ever reports an open issue,
 * and `ticket` is exactly that until the caller closes it. Shared by
 * `runApplyReview` and `runReview`, which each build it the same way right
 * before their own close — `runReview` reading the same lookup itself
 * (`implementationTicketOrUndefined`) for the red-checks retry too. Skipped
 * outright on a project that is not turbo, per `mergeGate`'s own doc — the
 * merge gate never asks there.
 *
 * The lookup is caught rather than left to raise: it exists only to feed a
 * gate that fires after this run, so a transient tracker failure here must
 * not sink the run itself — it reads the same as an implementation ticket
 * the lookup found none for, and `mergeGate` reports it as such.
 */
async function mergeGateContextFor(
  ports: MorningLoopPorts,
  ticket: PullRequestTicket,
  invocation: RunRecording,
  project: Pick<RegisteredProject, "turbo" | "manager">,
): Promise<MergeGateContext | undefined> {
  return project.turbo
    ? mergeGateContextOf(await implementationTicketOrUndefined(ports, ticket), invocation, project)
    : undefined;
}

/**
 * The one place a `MergeGateContext` is built, so every caller of the gate —
 * review, apply-review and rebase promotion — sets `requireGrantRecord` on
 * the manager's own repo alike.
 */
function mergeGateContextOf<Invocation extends MergeGateContext["invocation"]>(
  implementation: Ticket | undefined,
  invocation: Invocation,
  project: Pick<RegisteredProject, "manager">,
): MergeGateContext & { invocation: Invocation } {
  return {
    implementation,
    invocation,
    ...(project.manager !== undefined && { requireGrantRecord: true as const }),
  };
}

/**
 * `implementationTicketFor`, caught: a transient tracker failure reads the
 * same as an implementation ticket the lookup found none for.
 */
async function implementationTicketOrUndefined(
  ports: MorningLoopPorts,
  ticket: PullRequestTicket,
): Promise<Ticket | undefined> {
  return implementationTicketFor(ports.tracker, ticket).catch(() => undefined);
}

async function runApplyReview(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: ApplyReviewTicket,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
): Promise<
  | AppliedReview
  | LimitRefused
  | ProviderFailed
  | BudgetExhausted
  | Failed
  | PullRequestResolved
  | DiscoveryBlocked
> {
  const { manager } = project;
  const pullRequest = ticket.pullRequest.url;

  const resolved = await resolvedPullRequestOutcome(ports, ticket, (comment) =>
    ports.tracker.closeApplyReviewTicket(ticket, comment),
  );
  if (resolved !== undefined) {
    return resolved;
  }

  const mergeGateContext = await mergeGateContextFor(ports, ticket, invocation, project);

  const startedAt = ports.clock.now();
  let before: ApplyReviewAnswers;
  try {
    before = await ports.repoHost.readApplyReviewAnswers(
      pullRequest,
      startedAt,
    );
  } catch (error: unknown) {
    return infrastructureFailure(error);
  }
  if (before.unanswered === 0) {
    // No sandbox runs on this branch, so there is no fresh `routed` to read a
    // `Blocked on:` off — including on a retry right after `finishApplyReview`
    // itself failed to demote one. `implementation.openBlockers` (`isBlocked`)
    // reports the same fact independently of this call: it still counts the
    // edge an earlier pass's `blockOnIfOpen` added, for as long as the
    // blocker stays open.
    const implementation = await implementationTicketFor(ports.tracker, ticket).catch(
      () => undefined,
    );
    return finishApplyReview(
      ports,
      invocation,
      ticket,
      { kind: "applied-review", skipped: before.skipped },
      mergeGateContext,
      implementation !== undefined && isBlocked(implementation) ? implementation : undefined,
    );
  }

  const result = await runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // As `attemptRun`: two distinct calls so each resolves the overload that
    // actually matches.
    model === undefined
      ? ports.sandbox.applyReview(
          { ticket, checkout, spendCeiling, ...parts, onProgress, ...(manager !== undefined && { manager }), ...credentialParts(project) },
          onStarted,
        )
      : ports.sandbox.applyReview(
          {
            ticket,
            checkout,
            spendCeiling,
            ...modelParts(model),
            ...parts,
            onProgress,
            ...(manager !== undefined && { manager }),
            ...credentialParts(project),
          },
          onStarted,
        ),
  );
  if (result.kind === "failed") {
    return result;
  }
  const { outcome: run } = result;
  await reportSkippedPostRunCheck(ports, ticket, run);

  if (run.kind === "limit-refused" || run.kind === "provider-failed") {
    return routeCutOffDiscoveriesOrBlock(ports, ticket, run, cutOffReviewOutcome);
  }
  if (run.kind === "budget-exhausted") {
    return budgetExhaustedReviewOutcome(run);
  }
  if (run.kind === "model-refused") {
    return handModelRefusedBack(ports, ticket, run.refusal, run.tokensUsed, run.transcript);
  }

  // Routed before either of the run's own endings is decided: a blocking
  // discovery replaces both the gave-up and the thread-left-unanswered path
  // below, per CONTEXT.md's "Discovery" and "Hand back".
  const routing = await routeOrBlock(ports, ticket, run);
  if ("blocked" in routing) {
    return routing.blocked;
  }
  const { routed } = routing;

  if (run.kind === "gave-up") {
    return withDiscoveries(await handApplyReviewBack(ports, ticket, run, run.reason), routed);
  }
  if (run.kind === "uniform-files-reverted") {
    return withDiscoveries(
      await handPushUniformFilesBack(ports, ticket, "apply-review", run),
      routed,
    );
  }

  let answers: ApplyReviewAnswers;
  try {
    answers = await ports.repoHost.readApplyReviewAnswers(
      pullRequest,
      startedAt,
    );
  } catch (error: unknown) {
    const checkFailed: AppliedReview = {
      kind: "applied-review",
      review: run,
      tokensUsed: run.tokensUsed,
      notClosed: { kind: "check-failed", error: errorMessage(error) },
    };
    return withDiscoveries(checkFailed, routed);
  }
  if (answers.unanswered > 0) {
    const threads =
      answers.unanswered === 1 ? "1 thread" : `${answers.unanswered} threads`;
    return withDiscoveries(
      await handApplyReviewBack(
        ports,
        ticket,
        run,
        `the agent finished with ${threads} left unanswered on ${pullRequest}`,
      ),
      routed,
    );
  }

  const finished = await finishApplyReview(
    ports,
    invocation,
    ticket,
    {
      kind: "applied-review",
      review: run,
      tokensUsed: run.tokensUsed,
      answers: { applied: answers.appliedSince, declined: answers.declinedSince },
      skipped: answers.skipped,
    },
    mergeGateContext,
    routed !== undefined && leavesBlockedOnExisting(routed) ? routed.target : undefined,
  );
  return withDiscoveries(finished, routed);
}

/**
 * Marks `ticket`'s pull request ready for review, closes the ticket with a
 * comment saying what `applied` came to, then labels the pull request
 * `applied-review`. Never throws: a failure marking it ready is reported on
 * the iteration and leaves the ticket open. A failed close is first re-read
 * and counts only while the ticket is still open; the label and the merge gate
 * run either way, so a refused label is reported too, whether or not the
 * ticket closed.
 *
 * `stillBlocked`, when given, is the implementation ticket a `Blocked on:` the
 * run left still open belongs to (per CONTEXT.md's "Discovery"): the pull
 * request's own closing reference for it is demoted from `Closes #N.` to
 * `Part of #N.` first, so merging it does not close a ticket whose criterion
 * behind the blocker is still unmet. A failure demoting it is reported the
 * same way a failure marking the pull request ready is, and for the same
 * reason: the ticket must not close on the strength of a stale reference this
 * call could not rewrite.
 *
 * On a turbo project, once the close has been tried, this also runs the merge
 * gate (`mergeGate`) — `mergeGateContext.implementation` read by the caller
 * before the ticket closed — and folds its own verdict in as `merge`, also when
 * closing itself failed, the same as the label above. The merge gate is
 * unaffected by `stillBlocked`: a pull request it merges no longer closes the
 * ticket either, per the demotion above, so merging it is still the right
 * outcome.
 */
async function finishApplyReview(
  ports: MorningLoopPorts,
  invocation: Pick<RunRecording, "deferReady">,
  ticket: ApplyReviewTicket,
  applied: AppliedReview,
  mergeGateContext: MergeGateContext | undefined,
  stillBlocked?: Ticket,
): Promise<AppliedReview> {
  const pullRequest = ticket.pullRequest.url;
  if (stillBlocked !== undefined) {
    try {
      await ports.repoHost.demoteClosingReference(pullRequest, stillBlocked);
    } catch (error: unknown) {
      return {
        ...applied,
        notClosed: { kind: "demote-failed", error: errorMessage(error), ticket: stillBlocked },
      };
    }
  }
  let readyHeld: ReadyHold | undefined;
  try {
    readyHeld = await readyOnGreen(ports, invocation, pullRequest);
  } catch (error: unknown) {
    return {
      ...applied,
      notClosed: { kind: "ready-failed", error: errorMessage(error) },
    };
  }
  if (readyHeld?.kind === "checks-failing") {
    try {
      const checksRetry = await retryRedChecks(ports, ticket, readyHeld.head);
      readyHeld = { ...readyHeld, retry: checksRetry };
      if (checksRetry.kind === "exhausted") {
        await markChecksHandedBack(ports, pullRequest);
        await ports.tracker.handBack(ticket, CHECKS_STILL_FAILING_COMMENT(pullRequest));
        // The gate, given the red checks already read, labels the pull request
        // `ready-for-human` and uses up the grant, as it does for any red one.
        const merge =
          mergeGateContext === undefined
            ? undefined
            : await mergeGate(ports, ticket, mergeGateContext, { checks: "red", head: readyHeld.head });
        return { ...applied, readyHeld, ...(merge !== undefined && { merge }) };
      }
    } catch (error: unknown) {
      return {
        ...applied,
        notClosed: { kind: "retry-failed", error: errorMessage(error) },
      };
    }
  }
  let notClosed: AppliedReview["notClosed"];
  try {
    await ports.tracker.closeApplyReviewTicket(
      ticket,
      appliedReviewComment(pullRequest, applied.answers, stillBlocked, applied.skipped),
    );
  } catch (error: unknown) {
    // The tracker can report a failure for a close that went through, so the
    // ticket is re-read before the close counts as failed. Either way the
    // label and the merge gate still run: the gate is what records a pending
    // merge, and skipping it would leave the pull request unmerged for good.
    if (await ticketStillOpen(ports, ticket)) {
      notClosed = { kind: "close-failed", error: errorMessage(error) };
    }
  }
  const labelled = await labelClosedPullRequest(
    ports,
    pullRequest,
    APPLIED_REVIEW_LABEL,
  );
  const finished: AppliedReview = {
    ...applied,
    ...labelled,
    ...(stillBlocked !== undefined && { demoted: stillBlocked }),
    ...(readyHeld !== undefined && { readyHeld }),
    ...(notClosed !== undefined && { notClosed }),
  };
  // A pull request left a draft is never merged: the gate is given the checks
  // the ready-mark already read, so running ones are recorded pending beside
  // the ready-mark. A queued retry takes the gate's place: its own finish
  // fires it, once the checks are green.
  if (mergeGateContext === undefined || (readyHeld?.kind === "checks-failing" && readyHeld.retry !== undefined)) {
    return finished;
  }
  const merge = await mergeGate(ports, ticket, mergeGateContext, heldChecks(readyHeld));
  return { ...finished, merge };
}

/**
 * Whether `ticket` is still open, read fresh. True where the read cannot say
 * — it throws, or the backlog it reached is truncated without the ticket —
 * so an unconfirmed close is reported as failed rather than assumed made.
 */
async function ticketStillOpen(ports: MorningLoopPorts, ticket: ApplyReviewTicket): Promise<boolean> {
  try {
    const open = await findOpenTicket(ports.tracker, ticket.repo, ticket.number);
    return open.truncated || open.ticket !== undefined;
  } catch {
    return true;
  }
}

/** The comment an apply-review ticket is handed back with once its pull request is red after the one automatic retry. */
const CHECKS_STILL_FAILING_COMMENT = (pullRequest: PullRequestUrl): string =>
  `The checks on ${pullRequest} are still failing after one automatic fix attempt. It stays a draft: left for you.`;

/**
 * What a red apply-review finish comes to. A pull request carrying
 * `APPLY_REVIEW_RETRIED` has spent its one automatic retry, so it is
 * `exhausted`, and the caller (`finishApplyReview`) labels it
 * `CHECKS_HANDED_BACK` as it hands the ticket back. Any other has each failing check posted as a review thread
 * and a fresh apply-review ticket opened under the implementation ticket, and
 * is marked retried only once that ticket exists, so a failure part way never
 * spends a retry that was not queued. A `/apply-review` the developer
 * posts never marks a pull request, so never counts. Throws what a read or
 * write throws.
 */
async function retryRedChecks(
  ports: MorningLoopPorts,
  ticket: ApplyReviewTicket,
  head: CommitSha,
): Promise<ChecksRetry> {
  const retry = await queueChecksRetry(
    ports,
    ticket.pullRequest.url,
    head,
    () => implementationTicketFor(ports.tracker, ticket),
    ticket.number,
  );
  if (retry === undefined) {
    throw new Error(`the implementation ticket of ${ticketReference(ticket)} was not found`);
  }
  return retry;
}

/**
 * Labels `pullRequest` `CHECKS_HANDED_BACK`: the loop's one automatic retry is
 * spent and the checks read red again. Called by whoever acts on an
 * `exhausted` retry, never by `queueChecksRetry`, which only reads. Best
 * effort: a failed write is logged, never blocks the hand-back.
 */
async function markChecksHandedBack(ports: MorningLoopPorts, pullRequest: PullRequestUrl): Promise<void> {
  try {
    await ports.repoHost.labelPullRequest(pullRequest, CHECKS_HANDED_BACK);
  } catch (error: unknown) {
    console.warn(`Could not label ${pullRequest} ${CHECKS_HANDED_BACK}: ${errorMessage(error)}`);
  }
}

/**
 * `retryRedChecks`'s body, for any red `pullRequest` whose verdict read `head`: `exhausted` once it
 * carries `APPLY_REVIEW_RETRIED` (a pure read: the caller labels the hand-back, see
 * `markChecksHandedBack`), else the retry queued under the ticket
 * `implementation` finds, read only then. `undefined` where that finds none.
 * `current`, the apply-review ticket being finished if there is one, is never
 * taken for the queued retry.
 */
async function queueChecksRetry(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
  head: CommitSha,
  implementationOf: () => Promise<Ticket | undefined>,
  current?: IssueNumber,
): Promise<ChecksRetry | undefined> {
  if ((await ports.repoHost.readPullRequestLabels(pullRequest)).includes(APPLY_REVIEW_RETRIED)) {
    return { kind: "exhausted" };
  }
  const implementation = await implementationOf();
  if (implementation === undefined) {
    return undefined;
  }
  await postFailingCheckThreads(ports.repoHost, ports.clock, pullRequest, head);
  const checks = (await ports.repoHost.readFailingChecks(pullRequest, head)).map((check) => check.name);
  if (checks.length === 0) {
    throw new Error(`the checks on ${pullRequest} no longer read red, so no retry was queued`);
  }
  // A retry ticket a failed label write left open is the one queued retry:
  // reused, never a second.
  const title = applyReviewTitle(pullRequest);
  const existing = (await ports.tracker.listOpenIssues(implementation.repo)).issues.find(
    (issue) => issue.ticket.title === title && issue.ticket.number !== current,
  )?.ticket;
  const queued = existing ?? (await ports.tracker.createApplyReviewTicket(implementation, pullRequest));
  await ports.repoHost.labelPullRequest(pullRequest, APPLY_REVIEW_RETRIED);
  return { kind: "queued", ticket: queued, checks };
}

/**
 * The open ticket `pullRequest`'s body closes in its own repo: its
 * implementation ticket. `undefined` where it closes none — a reference an
 * apply-review run demoted, or a ticket no longer open.
 */
async function implementationTicketClosedBy(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
): Promise<Ticket | undefined> {
  const repo = pullRequestRepo(pullRequest);
  const number = pullRequestNumber(pullRequest);
  const closing = (await ports.repoHost.listPullRequestsClosingIssues(repo)).find(
    (candidate) => candidate.number === number,
  );
  const closes = closing?.closesIssues.find((issue) => sameRepo(issue.repo, repo));
  if (closes === undefined) {
    return undefined;
  }
  return (await findOpenTicket(ports.tracker, repo, closes.number)).ticket;
}

/**
 * Ticket `number` among `repo`'s open issues, read fresh. `ticket` is absent
 * where it is not open; `truncated` says the backlog read was cut short, so
 * its absence may only mean it was not reached. Throws what the read throws.
 */
async function findOpenTicket(
  tracker: Pick<IssueTracker, "listOpenIssues">,
  repo: RepoSlug,
  number: number,
): Promise<{ ticket: Ticket | undefined; truncated: boolean }> {
  const open = await tracker.listOpenIssues(repo);
  return {
    ticket: open.issues.find((issue) => issue.ticket.number === number)?.ticket,
    truncated: open.truncated,
  };
}

/**
 * The checks `read` gives for `pullRequest`, unless the repo host reports it
 * conflicting: GitHub runs no workflow on a conflicting pull request, so its
 * checks cannot have run on the code that will merge, and it reads pending
 * without `read` being called. The one home of that rule at the ready-mark.
 */
async function checksUnlessConflicting(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
  read: () => Promise<ChecksStatus>,
): Promise<ChecksStatus> {
  return (await ports.repoHost.readMergeStatus(pullRequest)) === "conflicting" ? "pending" : read();
}

/**
 * `checks` as the ready paths act on them: red checks get their failed runs
 * re-run once on `head` (`RepoHost.rerunFailedRuns`) and read pending
 * meanwhile, `rerun` true; anything else, or red after that re-run, comes back
 * as read.
 */
async function rerunIfRed(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
  head: CommitSha,
  checks: ChecksStatus,
): Promise<{ checks: ChecksStatus; rerun: boolean }> {
  if (checks === "red" && (await ports.repoHost.rerunFailedRuns(pullRequest, head))) {
    return { checks: "pending", rerun: true };
  }
  return { checks, rerun: false };
}

/**
 * Marks `pullRequest` ready for review only on green checks, read through
 * `settledChecks` — no checks at all reads pending, as the merge gate does
 * (ADR 0016, ADR 0017). Red checks first get their failed runs re-run once
 * on the head (`RepoHost.rerunFailedRuns`) and read pending meanwhile; only
 * red after that is failing. A pull request the repo host reports conflicting
 * reads pending without its checks being read. Checks still running when the wait ends leave it a
 * draft, recorded in `invocation` for `pendingReadySweep`; failing checks
 * leave it a draft, unmarked. Comes back with why it was held, or undefined once
 * marked. Throws what a check read or the ready-mark throws; a record that
 * could not be written is warned of rather than raised, since the pull
 * request is simply left for the developer.
 */
async function readyOnGreen(
  ports: MorningLoopPorts,
  invocation: Pick<RunRecording, "deferReady">,
  pullRequest: PullRequestUrl,
): Promise<ReadyHold | undefined> {
  const head = await ports.repoHost.readPullRequestHead(pullRequest);
  const read = await checksUnlessConflicting(ports, pullRequest, () =>
    settledChecks(ports.repoHost, ports.clock, pullRequest, head),
  );
  const { checks, rerun } = await rerunIfRed(ports, pullRequest, head, read);
  if (checks === "red") {
    return { kind: "checks-failing", head };
  }
  if (rerun || checks === "pending" || checks === "none") {
    await invocation.deferReady(pullRequest, ports.clock.now()).catch((error: unknown) => {
      console.warn(`Could not record the pending ready of ${pullRequest}: ${errorMessage(error)}`);
    });
    return { kind: "checks-running", head };
  }
  await ports.repoHost.markPullRequestReady(pullRequest);
  return undefined;
}

/** Checks read of one commit: `head` is the commit they belong to. */
interface ChecksReading {
  checks: ChecksStatus;
  head: CommitSha;
}

/** The checks a draft's ready-mark read, as `mergeGate` is given them; undefined once it was marked. */
function heldChecks(held: ReadyHold | undefined): ChecksReading | undefined {
  return held === undefined
    ? undefined
    : { checks: held.kind === "checks-failing" ? "red" : "pending", head: held.head };
}

/**
 * A sweep over the draft pull requests whose ready-mark waited on checks
 * still running (`State.pendingReadies`), built and called as
 * `pendingMergeSweep` is. Each call reads the checks of every one once
 * more, with no wait (a pull request the repo host reports conflicting reads
 * pending without them being read): green marks it ready for review, still running stays
 * pending until `PENDING_READY_LIMIT` and then is left for the developer, and
 * failing checks, once their failed runs were re-run on the head, leave it
 * a draft, unmarked, with the one automatic retry a
 * red apply-review finish gets (`queueChecksRetry`), under the ticket its
 * body closes. A pull request closed, merged or already marked ready by
 * hand settles quietly. Never throws: a failure leaves it pending for the
 * next call.
 */
export function pendingReadySweep(
  ports: MorningLoopPorts,
  state: Pick<InvocationState, "pendingReadies" | "deferReady" | "settleReady" | "pendingMerges" | "settleMerge">,
  settled: SettledReady[],
  handOff: LoopTurnHandOff,
): () => Promise<void> {
  const seen = new Set(state.pendingReadies().map((pending) => pending.pullRequest));
  return async () => {
    const due = state.pendingReadies().filter((pending) => seen.has(pending.pullRequest));
    for (const pending of state.pendingReadies()) {
      seen.add(pending.pullRequest);
    }
    for (const { pullRequest, deferredAt } of due) {
      try {
        if (
          (await ports.repoHost.pullRequestState(pullRequest)) !== "open" ||
          !(await ports.repoHost.isPullRequestDraft(pullRequest))
        ) {
          await state.settleReady(pullRequest);
          continue;
        }
        const head = await ports.repoHost.readPullRequestHead(pullRequest);
        const { checks, rerun } = await rerunIfRed(
          ports,
          pullRequest,
          head,
          await checksUnlessConflicting(ports, pullRequest, () => ports.repoHost.readChecksStatus(pullRequest, head)),
        );
        if (rerun) {
          // The re-run restarts the wait: the day's limit counts from now,
          // not from the deferral the red checks came of.
          await state.deferReady(pullRequest, ports.clock.now());
          continue;
        }
        let held: string | undefined;
        let noChecksOn: string | undefined;
        let retry: ChecksRetry | undefined;
        if (checks === "green") {
          await ports.repoHost.markPullRequestReady(pullRequest);
          settled.push({ pullRequest, outcome: "ready-for-review" });
        } else if (checks === "red") {
          held = "checks failing";
          retry = await queueChecksRetry(ports, pullRequest, head, () => implementationTicketClosedBy(ports, pullRequest));
          if (retry?.kind === "exhausted") {
            await markChecksHandedBack(ports, pullRequest);
          }
        } else if (ports.clock.now().getTime() - deferredAt.getTime() >= PENDING_READY_LIMIT) {
          if (checks === "none") {
            noChecksOn = head;
          }
          held = noChecksOn === undefined ? "checks still running after a day" : `no checks ran on ${noChecksOn}`;
        } else {
          continue;
        }
        if (held !== undefined) {
          // A turboable pull request's merge is pending beside this ready
          // record, and `pendingMergeSweep` would read the draft left here as
          // withdrawn consent: the merge is left for the developer now, as
          // the gate would have, and the one line says so.
          const merge = state.pendingMerges().find((record) => record.pullRequest === pullRequest);
          if (merge === undefined) {
            settled.push({
              pullRequest,
              outcome:
                checks === "red"
                  ? { kind: "checks-failing", head, ...(retry !== undefined && { retry }) }
                  : noChecksOn !== undefined
                    ? { kind: "no-checks", head: noChecksOn }
                    : "left-for-you",
            });
          } else if (retry?.kind === "queued") {
            // The queued retry's own finish fires the gate once green.
            settled.push({ pullRequest, outcome: { kind: "checks-failing", head, retry } });
            await state.settleMerge(merge);
          } else {
            const verdict = await leftForHuman(ports, pullRequest, held);
            if (verdict.kind === "left-for-human") {
              handOff.settledMerges.push({ pullRequest, merge: verdict });
            }
            await state.settleMerge(merge);
          }
        }
        await state.settleReady(pullRequest);
      } catch (error: unknown) {
        console.warn(`Could not settle the pending ready of ${pullRequest}: ${errorMessage(error)}`);
      }
    }
  };
}

/**
 * The merge gate: whether `context.implementation` — `ticket`'s own
 * implementation ticket, resolved by the caller while it was still open —
 * carried `turboable` before its own run started — `CONTEXT.md`'s
 * "Turboable", ADR 0009 — and, only then, whether the pull request's own
 * checks read green — waiting out a pending read, up to `CHECKS_WAIT` —
 * attempting the merge itself to settle mergeable. Fires once, right after
 * the one apply-review run, or the one clean review, already in the loop, or
 * once when a rebase leaves a handed-back draft green (`promoteHandedBack`);
 * never on a `/rebase` otherwise, whatever it finds. Checks still pending when that wait ends
 * leave the pull request unlabelled, its merge recorded pending for
 * `pendingMergeSweep`, which reads them again. `readChecks`, given where
 * the ready-mark already read those checks and left the draft, stands in for
 * the wait: the gate takes that result as the checks. Never throws:
 * every read this makes past `implementation` and `span` is guarded, so a
 * tracker or repo host failure comes back as a verdict rather than sinking a
 * ticket that has already closed.
 *
 * `context.implementation` absent, or carrying no run span, reads the same
 * as never labelled `turboable`: none of the three is a grant the gate
 * rejected, so the verdict carries no `declinedGrant` for any of the
 * three, and `CONTEXT.md`'s "Turboable" already documents the first two as
 * known gaps.
 */
async function mergeGate(
  ports: MorningLoopPorts,
  ticket: PullRequestTicket,
  context: MergeGateContext,
  readChecks?: ChecksReading,
): Promise<MergeGate> {
  // Read before the verdict and used up after it, whatever it is: a record
  // vouches for one firing of the gate (ADR 0012).
  const grants = await context.invocation.grants().catch(() => []);
  let verdict = await decideMerge(ports, ticket, context, grants, readChecks);
  const { implementation } = context;
  if (verdict.kind === "checks-pending" && implementation !== undefined) {
    // Recorded before the grant is used up: a record the gate could not write
    // leaves the pull request for the developer rather than pending for ever.
    try {
      await context.invocation.deferMerge(
        implementation,
        ticket.pullRequest.url,
        ports.clock.now(),
        context.requireGrantRecord,
      );
    } catch (error: unknown) {
      console.warn(
        `Could not record the pending merge of ${ticket.pullRequest.url}: ${errorMessage(error)}`,
      );
      verdict = await leftForHuman(ports, ticket.pullRequest.url, "checks still running");
    }
  }
  if (implementation !== undefined) {
    await context.invocation.consumeGrant(implementation).catch((error: unknown) => {
      console.warn(
        `Could not use up the grant record for ${ticketReference(implementation)}: ${errorMessage(error)}`,
      );
    });
  }
  return verdict;
}

/**
 * A sweep over the pull requests whose merge gate gave up waiting on checks
 * still running (`State.pendingMerges`), built once per invocation and
 * called once per turn of the loop. Each call reads the checks of every
 * pending merge once more, with no wait: green and mergeable merges, pending
 * stays pending, and anything else — failing checks, a refused merge, an
 * unreadable pull request — labels the pull request `ready-for-human`, as
 * the gate would have, as does one pending for longer than
 * `PENDING_MERGE_LIMIT`. A pull request closed or merged by hand settles
 * quietly, unmerged and unlabelled, as does one whose pull request the
 * developer has put back to draft, which withdraws their consent to the merge;
 * the summary names that drop. A merge that was already pending when the sweep was
 * built, or at its previous call, is read; one recorded since is left for the
 * next call, so the checks it was just waited on are not read straight away.
 * Its implementation ticket no longer open settles it without a read, and
 * without the draft check. Never
 * throws: a failure leaves the merge pending for the next call.
 */
export function pendingMergeSweep(
  ports: MorningLoopPorts,
  state: Pick<InvocationState, "pendingMerges" | "pendingReadies" | "settleMerge">,
  settled: SettledMerge[],
): () => Promise<void> {
  const seen = new Set(state.pendingMerges().map(ticketKey));
  return async () => {
    const due = state.pendingMerges().filter((pending) => seen.has(ticketKey(pending)));
    for (const pending of state.pendingMerges()) {
      seen.add(ticketKey(pending));
    }
    for (const pending of due) {
      try {
        if ((await ports.repoHost.pullRequestState(pending.pullRequest)) !== "open") {
          await state.settleMerge(pending);
          continue;
        }
        const { ticket: implementation, truncated } = await findOpenTicket(
          ports.tracker,
          pending.repo,
          pending.number,
        );
        if (implementation === undefined) {
          if (!truncated) {
            await state.settleMerge(pending);
          }
          continue;
        }
        // Still a draft only because its ready-mark waits on those checks too:
        // the ready sweep, run first, decides it, not the developer.
        if (hasPendingReady(state.pendingReadies(), pending.pullRequest)) {
          continue;
        }
        if (await ports.repoHost.isPullRequestDraft(pending.pullRequest)) {
          settled.push({ pullRequest: pending.pullRequest, merge: { kind: "withdrawn" } });
          await state.settleMerge(pending);
          continue;
        }
        let verdict = await mergeWhenGreen(ports, pending.pullRequest, implementation, (head) =>
          ports.repoHost.readChecksStatus(pending.pullRequest, head),
          // A deferred merge keeps the trailer the gate's own merge would have carried.
          pending.grantVouched === true ? grantRecordTrailer(implementation) : undefined,
        );
        if (
          verdict.kind === "checks-pending" &&
          ports.clock.now().getTime() - pending.deferredAt.getTime() >= PENDING_MERGE_LIMIT
        ) {
          // An empty rollup is CI never having started (ADR 0017).
          const reason =
            verdict.noChecksOn === undefined
              ? "checks still running after a day"
              : `no checks ran on ${verdict.noChecksOn}`;
          verdict = await leftForHuman(ports, pending.pullRequest, reason);
        }
        if (verdict.kind === "merged" || verdict.kind === "left-for-human") {
          settled.push({ pullRequest: pending.pullRequest, merge: verdict });
        }
        if (verdict.kind !== "checks-pending") {
          await state.settleMerge(pending);
        }
      } catch (error: unknown) {
        console.warn(`Could not settle the pending merge of ${pending.pullRequest}: ${errorMessage(error)}`);
      }
    }
  };
}

/**
 * What a path under {@link SANDBOX_DIRECTORY} starts with: a diff touching one
 * is never merged by the manager, since the image's `RUN` steps execute on
 * the host.
 */
const SANDBOX_PREFIX = `${SANDBOX_DIRECTORY}/`;

async function decideMerge(
  ports: MorningLoopPorts,
  ticket: PullRequestTicket,
  context: MergeGateContext,
  grants: readonly GrantRecord[],
  readChecks: ChecksReading | undefined,
): Promise<MergeGate> {
  const { implementation } = context;
  if (implementation === undefined) {
    return {
      kind: "not-turboable",
      reason: "could not find its implementation ticket",
    };
  }
  const span = runSpanFor(context.invocation.runSpans(), implementation);
  if (span === undefined) {
    return {
      kind: "not-turboable",
      reason: "its implementation ticket carries no run span",
    };
  }
  let consent: GrantConsent;
  try {
    consent = await ports.tracker.wasTurboableAt(
      implementation,
      span.startedAt,
      context.invocation.runSpans(),
      grants,
    );
  } catch (error: unknown) {
    return { kind: "timeline-unreadable", error: errorMessage(error) };
  }
  if (!consent.consented) {
    switch (consent.reason) {
      case "never-labeled":
        return { kind: "not-turboable", reason: "never labelled turboable" };
      case "inside-run-span":
        return {
          kind: "not-turboable",
          reason: "turboable granted inside a run span",
          declinedGrant: "inside-run-span",
        };
      case "not-labeled-in-time":
        return {
          kind: "not-turboable",
          reason: "not turboable before its own run started",
          declinedGrant: "too-late",
        };
      default: {
        const unhandled: never = consent.reason;
        return { kind: "timeline-unreadable", error: `unrecognised turboable consent reason: ${String(unhandled)}` };
      }
    }
  }

  if (
    context.requireGrantRecord === true &&
    grantsFor(grants, implementation, TURBOABLE_LABEL).length === 0
  ) {
    return {
      kind: "not-turboable",
      reason: "turboable on the manager's own repo counts only with a grant record",
      declinedGrant: "no-grant-record",
    };
  }

  // Checks the caller's ready-mark already read are not waited on again, but
  // only when they are those of the head the merge pins.
  return mergeWhenGreen(
    ports,
    ticket.pullRequest.url,
    implementation,
    (head) =>
      readChecks !== undefined && readChecks.head === head
        ? Promise.resolve(readChecks.checks)
        : settledChecks(ports.repoHost, ports.clock, ticket.pullRequest.url, head),
    // A merge on the manager's own repo only got here with a grant record, so
    // the merge commit says so for a later reader of master's history.
    context.requireGrantRecord === true
      ? grantRecordTrailer(implementation)
      : undefined,
  );
}

/**
 * Merges `pullRequest` if it is green and mergeable, once `readChecks` has
 * read its checks; the consent behind it already settled by the caller.
 * Checks still `pending` come back as `checks-pending`, neither merged nor
 * labelled. Everything else short of a merge is left for the developer.
 */
async function mergeWhenGreen(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
  implementation: Ticket,
  readChecks: (head: CommitSha) => Promise<ChecksStatus>,
  trailer?: MergeTrailer,
): Promise<MergeGate> {
  let head: CommitSha;
  try {
    head = await ports.repoHost.readPullRequestHead(pullRequest);
    const paths = await ports.repoHost.readPullRequestPaths(pullRequest);
    if (paths.some((path) => path.startsWith(SANDBOX_PREFIX))) {
      return leftForHuman(ports, pullRequest, `its diff touches ${SANDBOX_PREFIX}`);
    }
  } catch (error: unknown) {
    return leftForHuman(ports, pullRequest, errorMessage(error));
  }
  let checks: ChecksStatus;
  try {
    checks = await readChecks(head);
  } catch (error: unknown) {
    return leftForHuman(ports, pullRequest, errorMessage(error));
  }
  if (checks === "pending" || checks === "none") {
    return checks === "none" ? { kind: "checks-pending", noChecksOn: head } : { kind: "checks-pending" };
  }
  if (checks !== "green") {
    return leftForHuman(ports, pullRequest, "checks failing");
  }
  try {
    await ports.repoHost.mergePullRequest(pullRequest, head, trailer);
    return { kind: "merged", implementationTicket: implementation };
  } catch (error: unknown) {
    return leftForHuman(ports, pullRequest, errorMessage(error));
  }
}

/**
 * `pullRequest` left for the developer: labelled
 * `READY_FOR_HUMAN_PULL_REQUEST_LABEL`, `reason` carried along for the
 * summary. As `labelClosedPullRequest`: a refused label is reported on the
 * outcome, never raised.
 */
async function leftForHuman(
  ports: MorningLoopPorts,
  pullRequest: PullRequestUrl,
  reason: string,
): Promise<MergeGate> {
  const labelled = await labelClosedPullRequest(
    ports,
    pullRequest,
    READY_FOR_HUMAN_PULL_REQUEST_LABEL,
  );
  return { kind: "left-for-human", reason, ...labelled };
}

/**
 * `ticket`'s own implementation ticket: `tracker.listOpenIssues`'s own parent
 * lookup (`parentTicketIn`) — the same one `discoveryTargetFor` in
 * `discovery-routing.ts` does for a pull request ticket's discoveries.
 * `undefined` where either read misses: a truncated backlog, most likely,
 * since the implementation ticket stays open, relabelled `ready-for-human`,
 * once its own run hands off.
 */
async function implementationTicketFor(
  tracker: Pick<IssueTracker, "listOpenIssues">,
  ticket: PullRequestTicket,
): Promise<Ticket | undefined> {
  const open = await tracker.listOpenIssues(ticket.repo);
  return parentTicketIn(open, ticket);
}

/** Hands back an apply-review run that gave up or left a thread unanswered. */
async function handApplyReviewBack(
  ports: MorningLoopPorts,
  ticket: ApplyReviewTicket,
  run: ReviewFinished | ApplyReviewGaveUp,
  reason: string,
): Promise<Failed> {
  const failure: GaveUp = { kind: "gave-up", reason };
  const handedBack = await handBack(ports, ticket, {
    ...failure,
    ticketKind: "apply-review",
    output: run.output,
    pullRequest: ticket.pullRequest.url,
    ...(run.kind === "gave-up" && run.movedHead !== undefined && { movedHead: run.movedHead }),
    ...transcriptField(run.transcript),
  });
  return {
    kind: "failed",
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    failure,
    handedBack,
  };
}

/**
 * Comments on `ticket` when an apply-review or rebase run's post-run read of
 * the repo host could not authenticate (`Ended.postRunCheckSkipped`), whatever
 * kind the run ended as: the run's outcome stands, but nothing else would
 * tell the developer its push went unchecked. A failed comment is only
 * warned about — it never changes how the run is handled.
 */
async function reportSkippedPostRunCheck(
  ports: MorningLoopPorts,
  ticket: ApplyReviewTicket | RebaseTicket,
  run: { postRunCheckSkipped?: { reason: string } },
): Promise<void> {
  if (run.postRunCheckSkipped === undefined) {
    return;
  }
  try {
    await ports.tracker.comment(ticket, run.postRunCheckSkipped.reason);
  } catch (error) {
    console.warn(
      `Could not comment on ${ticketReference(ticket)} that its post-run check was skipped: ${errorMessage(error)}`,
    );
  }
}

/**
 * Hands back an apply-review or rebase run whose push touched a uniform
 * file: the sandbox has already tried forcing it back
 * (`container-sandbox.ts`'s `revertPushIfUniformFilesTouched`), so there is
 * no branch here to discard — only the ticket to hand back, naming which
 * files, and, when the force-back itself failed, why.
 */
async function handPushUniformFilesBack(
  ports: MorningLoopPorts,
  ticket: ApplyReviewTicket | RebaseTicket,
  ticketKind: "apply-review" | "rebase",
  run: UniformFilesReverted,
): Promise<Failed> {
  const failure: UniformFilesTouched = { kind: "uniform-files-touched", files: run.files };
  const handedBack = await handBack(ports, ticket, {
    ...failure,
    ticketKind,
    pullRequest: ticket.pullRequest.url,
    ...(run.notReverted !== undefined && { notReverted: run.notReverted }),
    ...transcriptField(run.transcript),
  });
  return {
    kind: "failed",
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    failure,
    handedBack,
  };
}

/**
 * A rebase ticket's own run: the agent replays the pull request the ticket
 * names onto its base branch and force-pushes it itself, from a clone on that
 * pull request's branch. Whether it worked is read back from the repo host,
 * never taken from the agent's say-so: the ticket closes, and `needs-rebase`
 * comes off the pull request, only once it no longer conflicts. Its draft
 * state is never touched — a rebase promotes nothing, and removing the label
 * is the whole signal that it no longer needs one.
 *
 * A pull request that needs no rebase when the iteration starts has nothing to
 * rebase, so no run is started: the ticket closes all the same.
 *
 * An agent that gave up — a force-push the repo host rejected included — or a
 * run that left the pull request still conflicting is handed back, and so,
 * with no run, is a pull request whose mergeability never settles once it is
 * confirmed still open. Either way `needs-rebase` is left on. A repo host or
 * sandbox that could not otherwise do its part before the agent started is an
 * infrastructure failure, and a limit or model refusal reads as for an
 * apply-review ticket. A read, label removal or close that fails after the
 * run is reported on the iteration, never raised.
 *
 * A pull request already merged or closed by the time the iteration starts is
 * checked for before any of that, ahead of even asking whether it needs a
 * rebase: it is commonly the reason mergeability would never have settled,
 * and its branch is commonly gone too. The ticket is closed with a comment
 * naming which, and no run starts.
 */
async function runRebase(
  ports: MorningLoopPorts,
  project: RegisteredProject,
  ticket: RebaseTicket,
  invocation: RunRecording,
  spendCeiling: Usd,
  model: ResolvedModel | undefined,
): Promise<
  | Rebased
  | LimitRefused
  | ProviderFailed
  | BudgetExhausted
  | Failed
  | PullRequestResolved
  | DiscoveryBlocked
> {
  const { manager, turbo } = project;
  const pullRequest = ticket.pullRequest.url;

  const resolved = await resolvedPullRequestOutcome(ports, ticket, (comment) =>
    ports.tracker.closeRebaseTicket(ticket, comment),
  );
  if (resolved !== undefined) {
    return resolved;
  }

  // Read before the ticket closes, as for an apply-review ticket: the
  // implementation ticket is found through the rebase ticket's own parent link.
  const promotion = turbo ? await rebasePromotionFor(ports, ticket, invocation, project) : undefined;

  let needsRebase: boolean;
  try {
    needsRebase = await ports.repoHost.needsRebase(pullRequest);
  } catch (error: unknown) {
    if (error instanceof MergeabilityUnknown) {
      const reason = errorMessage(error);
      const failure: UnsettledMergeability = { kind: "unsettled-mergeability", reason };
      const handedBack = await handBack(ports, ticket, { ...failure, pullRequest });
      return { kind: "failed", failure, handedBack };
    }
    return infrastructureFailure(error);
  }
  if (!needsRebase) {
    return finishRebase(ports, ticket, { kind: "rebased" }, promotion);
  }

  const result = await runInSandbox(ports, project, ticket, spendCeiling, model, invocation, (checkout, onStarted, parts, onProgress) =>
    // As `attemptRun`: two distinct calls so each resolves the overload that
    // actually matches.
    model === undefined
      ? ports.sandbox.rebase(
          { ticket, checkout, spendCeiling, ...parts, onProgress, ...(manager !== undefined && { manager }), ...credentialParts(project) },
          onStarted,
        )
      : ports.sandbox.rebase(
          {
            ticket,
            checkout,
            spendCeiling,
            ...modelParts(model),
            ...parts,
            onProgress,
            ...(manager !== undefined && { manager }),
            ...credentialParts(project),
          },
          onStarted,
        ),
  );
  if (result.kind === "failed") {
    return result;
  }
  const { outcome: run } = result;
  await reportSkippedPostRunCheck(ports, ticket, run);

  if (run.kind === "limit-refused" || run.kind === "provider-failed") {
    return routeCutOffDiscoveriesOrBlock(ports, ticket, run, cutOffReviewOutcome);
  }
  if (run.kind === "budget-exhausted") {
    return budgetExhaustedReviewOutcome(run);
  }
  if (run.kind === "model-refused") {
    return handModelRefusedBack(ports, ticket, run.refusal, run.tokensUsed, run.transcript);
  }

  // Routed before either of the run's own endings is decided: a blocking
  // discovery replaces both the gave-up and the still-conflicting path
  // below, per CONTEXT.md's "Discovery" and "Hand back".
  const routing = await routeOrBlock(ports, ticket, run);
  if ("blocked" in routing) {
    return routing.blocked;
  }
  const { routed } = routing;

  if (run.kind === "gave-up") {
    return withDiscoveries(await handRebaseBack(ports, ticket, run, run.reason), routed);
  }
  if (run.kind === "uniform-files-reverted") {
    return withDiscoveries(await handPushUniformFilesBack(ports, ticket, "rebase", run), routed);
  }

  try {
    needsRebase = await ports.repoHost.needsRebase(pullRequest);
  } catch (error: unknown) {
    const checkFailed: Rebased = {
      kind: "rebased",
      rebase: run,
      tokensUsed: run.tokensUsed,
      notClosed: { kind: "check-failed", error: errorMessage(error) },
    };
    return withDiscoveries(checkFailed, routed);
  }
  if (needsRebase) {
    // Which of the two it is only words the hand-back, so a failed read
    // falls back to the older, conflict-only wording.
    const behindOnly = (await ports.repoHost.readMergeStatus(pullRequest).catch(() => "conflicting")) === "behind";
    return withDiscoveries(
      await handRebaseBack(
        ports,
        ticket,
        run,
        behindOnly
          ? `the agent finished, but ${pullRequest} is still behind its base branch`
          : `the agent finished, but ${pullRequest} still conflicts with its base branch`,
      ),
      routed,
    );
  }

  const finished = await finishRebase(
    ports,
    ticket,
    { kind: "rebased", rebase: run, tokensUsed: run.tokensUsed },
    promotion,
  );
  return withDiscoveries(finished, routed);
}

/**
 * What a rebase finish needs to promote a handed-back pull request: the merge
 * gate's own context, built before the ticket closes, and whether a review or
 * apply-review ticket for the pull request is still open — eligible or not,
 * so one in progress, blocked or handed back counts — whose own finish
 * would fire the gate instead.
 */
interface RebasePromotion {
  context: MergeGateContext & { invocation: Pick<RunRecording, "deferReady"> };
  queued: boolean;
}

/** Whether `ticket` is a review or apply-review ticket, whose own finish fires the merge gate. */
function isReviewPassTicket(ticket: Ticket): boolean {
  return ticket.pullRequest?.kind === "apply-review" || ticket.pullRequest?.kind === "review";
}

/**
 * Builds `RebasePromotion` for a rebase `ticket` of a turbo project. Caught,
 * like `mergeGateContextFor`: it only feeds a promotion that happens after the
 * run, so a transient tracker failure reads as nothing to promote.
 */
async function rebasePromotionFor(
  ports: MorningLoopPorts,
  ticket: RebaseTicket,
  invocation: RunRecording,
  project: Pick<RegisteredProject, "manager">,
): Promise<RebasePromotion | undefined> {
  try {
    const open = await ports.tracker.listOpenIssues(ticket.repo);
    const implementation = parentTicketIn(open, ticket);
    if (implementation === undefined) {
      return undefined;
    }
    const retryTitle = applyReviewTitle(ticket.pullRequest.url);
    const queued = open.issues.some(
      (issue) =>
        issue.ticket.title === retryTitle ||
        (issue.parent === implementation.number && isReviewPassTicket(issue.ticket)),
    );
    return { context: mergeGateContextOf(implementation, invocation, project), queued };
  } catch {
    return undefined;
  }
}

/**
 * Once a rebase has left `ticket`'s pull request green: if it is a draft
 * one handed back for red checks — it carries
 * `CHECKS_HANDED_BACK`, and no review or apply-review ticket, the retry
 * included, is still open — marks it ready for review and fires the merge
 * gate on it, with the Turboable check. Any other pull request, a ready one
 * included, is left as it was, and red checks leave it untouched. A draft handed back before
 * `CHECKS_HANDED_BACK` existed lacks it and is never promoted (it fails safe), and nothing removes the label,
 * so "left for still-red checks" holds only while nobody changes that draft. Never throws.
 */
async function promoteHandedBack(
  ports: MorningLoopPorts,
  ticket: RebaseTicket,
  promotion: RebasePromotion,
): Promise<Pick<Rebased, "readyHeld" | "merge">> {
  const pullRequest = ticket.pullRequest.url;
  try {
    if (promotion.queued || !(await ports.repoHost.isPullRequestDraft(pullRequest))) {
      return {};
    }
    if (!(await ports.repoHost.readPullRequestLabels(pullRequest)).includes(CHECKS_HANDED_BACK)) {
      return {};
    }
    const readyHeld = await readyOnGreen(ports, promotion.context.invocation, pullRequest);
    if (readyHeld?.kind === "checks-failing") {
      return {};
    }
    const merge = await mergeGate(ports, ticket, promotion.context, heldChecks(readyHeld));
    return { ...(readyHeld !== undefined && { readyHeld }), merge };
  } catch (error: unknown) {
    console.warn(`Could not promote ${pullRequest} after its rebase: ${errorMessage(error)}`);
    return {};
  }
}

/**
 * Takes `needs-rebase` off `ticket`'s pull request, then closes the ticket
 * with a comment saying what `rebased` came to. Never throws: whichever step
 * fails is reported on the iteration, and the ticket left open.
 *
 * The label comes off before the ticket closes, and closing is skipped if it
 * doesn't: a comment claiming the label is gone would be wrong if it were
 * posted first and the removal then failed.
 */
async function finishRebase(
  ports: MorningLoopPorts,
  ticket: RebaseTicket,
  rebased: Rebased,
  promotion?: RebasePromotion,
): Promise<Rebased> {
  const pullRequest = ticket.pullRequest.url;
  try {
    await ports.repoHost.removeNeedsRebaseLabel(pullRequest);
  } catch (error: unknown) {
    return {
      ...rebased,
      notClosed: { kind: "label-failed", error: errorMessage(error) },
    };
  }
  try {
    await ports.tracker.closeRebaseTicket(
      ticket,
      rebasedComment(pullRequest, rebased),
    );
  } catch (error: unknown) {
    return {
      ...rebased,
      notClosed: { kind: "close-failed", error: errorMessage(error) },
    };
  }
  return promotion === undefined ? rebased : { ...rebased, ...(await promoteHandedBack(ports, ticket, promotion)) };
}

/**
 * Hands back a rebase ticket whose run gave up or left its pull request
 * conflicting.
 */
async function handRebaseBack(
  ports: MorningLoopPorts,
  ticket: RebaseTicket,
  run: RebaseFinished | RebaseGaveUp,
  reason: string,
): Promise<Failed> {
  const failure: GaveUp = { kind: "gave-up", reason };
  const handedBack = await handBack(ports, ticket, {
    ...failure,
    ticketKind: "rebase",
    output: run.output,
    pullRequest: ticket.pullRequest.url,
    ...(run.kind === "gave-up" && run.movedHead !== undefined && { movedHead: run.movedHead }),
    ...transcriptField(run.transcript),
  });
  return {
    kind: "failed",
    tokensUsed: run.tokensUsed,
    ...(run.transcript !== undefined && { transcript: run.transcript }),
    failure,
    handedBack,
  };
}


/**
 * What a run request carries of `model`: its name, and the effort level the
 * model defaults named for it, where they named one.
 */
function modelParts(model: ResolvedModel): { model: ModelName; effort?: EffortLevel } {
  return {
    model: model.name,
    ...(model.effort !== undefined && { effort: model.effort }),
  };
}
