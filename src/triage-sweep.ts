import { errorMessage } from "./error-message.ts";
import type { InvocationState } from "./invocation-state.ts";
import type {
  Clock,
  IssueNumber,
  IssueTracker,
  RepoSlug,
  Ticket,
  TriageCandidate,
  TriageDestination,
  TriageJudge,
  TriageVerdict,
} from "./ports/index.ts";

/** The verbs the sweep calls, narrowed to what it needs. */
export interface TriageSweepPorts {
  tracker: Pick<IssueTracker, "listNeedsTriage" | "moveOutOfTriage" | "comment" | "blockOnIfOpen">;
  triageJudge: TriageJudge;
  clock: Pick<Clock, "now">;
}

/** One forced item the sweep applied: what was done to the ticket, and the fact that forced it. */
export interface AppliedTriage {
  ticket: Ticket;
  action: string;
  fact: string;
}

/** What a triage sweep of one project came to. */
export interface TriageSweepOutcome {
  repo: RepoSlug;
  applied: AppliedTriage[];
  /** Why the sweep could not finish, when it could not. */
  error?: string;
}

/**
 * A triage sweep of one project: applies standup's forced items
 * (`.claude/skills/standup/SKILL.md`, §3) to its open `needs-triage` tickets,
 * the ones the judge answers with a single action. Each applied item gets a
 * `Decision (standup, <date>)` comment naming the fact that forced it. Any
 * other ticket is a fork: it stays `needs-triage`, untouched, and is recorded
 * in `state` with the `updatedAt` it had, so no later sweep judges it again
 * until it changes. A ticket the judge or the tracker failed on is not
 * recorded, so the next sweep tries it again. The sweep never closes a ticket
 * and never grants `turboable`: a person does. Never throws.
 */
export async function triageSweep(
  ports: TriageSweepPorts,
  state: Pick<InvocationState, "projectStates" | "recordTriageJudged">,
  repo: RepoSlug,
): Promise<TriageSweepOutcome> {
  const outcome: TriageSweepOutcome = { repo, applied: [] };
  try {
    const judged = state.projectStates().get(repo)?.triageJudged ?? new Map<IssueNumber, Date>();
    const forks = new Map<IssueNumber, Date>();
    for (const candidate of await ports.tracker.listNeedsTriage(repo)) {
      const before = judged.get(candidate.ticket.number);
      if (before !== undefined && before.getTime() >= candidate.updatedAt.getTime()) {
        forks.set(candidate.ticket.number, before);
        continue;
      }
      try {
        const verdict = await ports.triageJudge.judge({
          ticket: candidate.ticket,
          body: candidate.body,
          comments: candidate.comments,
          openBlockers: candidate.openBlockers,
        });
        const applied = await apply(ports, candidate, verdict);
        if (applied === undefined) {
          forks.set(candidate.ticket.number, candidate.updatedAt);
        } else {
          outcome.applied.push(applied);
        }
      } catch (error: unknown) {
        outcome.error = errorMessage(error);
      }
    }
    if (forks.size > 0 || judged.size > 0) {
      state.recordTriageJudged(repo, forks);
    }
  } catch (error: unknown) {
    outcome.error = errorMessage(error);
  }
  return outcome;
}

/** Applies `verdict` to `ticket`; what it applied, or `undefined` for a fork. */
async function apply(
  ports: TriageSweepPorts,
  candidate: TriageCandidate,
  verdict: TriageVerdict,
): Promise<AppliedTriage | undefined> {
  switch (verdict.kind) {
    case "ready-for-agent":
      return moveTo(ports, candidate.ticket, "ready-for-agent", verdict.fact);
    case "ready-for-human":
      return moveTo(ports, candidate.ticket, "ready-for-human", verdict.fact);
    case "blocked-by": {
      // A blocker already linked, or no longer open, forces nothing.
      const linked = verdict.blocker;
      if (candidate.openBlockers.some(({ repo, number }) => repo === linked.repo && number === linked.number)) {
        return undefined;
      }
      if (!(await ports.tracker.blockOnIfOpen(candidate.ticket, linked))) {
        return undefined;
      }
      const action = `blocked by ${linked.repo}#${linked.number}`;
      await comment(ports, candidate.ticket, action, verdict.fact);
      return { ticket: candidate.ticket, action, fact: verdict.fact };
    }
    default:
      return undefined;
  }
}

/** Moves `ticket` out of `needs-triage` into `destination`, then records why. */
async function moveTo(
  ports: TriageSweepPorts,
  ticket: Ticket,
  destination: TriageDestination,
  fact: string,
): Promise<AppliedTriage> {
  await ports.tracker.moveOutOfTriage(ticket, destination);
  await comment(ports, ticket, destination, fact);
  return { ticket, action: destination, fact };
}

/** Posts the decision comment, in the form standup writes it. */
async function comment(
  ports: TriageSweepPorts,
  ticket: Ticket,
  action: string,
  fact: string,
): Promise<void> {
  const date = ports.clock.now().toISOString().slice(0, 10);
  await ports.tracker.comment(
    ticket,
    `Decision (standup, ${date}): ${action}, because ${fact}.`,
  );
}
