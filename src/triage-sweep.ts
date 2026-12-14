import { errorMessage } from "./error-message.ts";
import { returnAnsweredHandBacks, type AnsweredHandBackPorts } from "./answered-hand-back.ts";
import type { InvocationState } from "./invocation-state.ts";
import { GHOST_LOGIN, isRepoOwner, type Login } from "./ports/index.ts";
import type {
  Clock,
  IssueNumber,
  IssueReference,
  IssueTracker,
  RepoSlug,
  Ticket,
  TriageCandidate,
  TriageDestination,
  TriageJudge,
  TriageVerdict,
} from "./ports/index.ts";

/** The verbs the sweep calls, narrowed to what it needs. */
export interface TriageSweepPorts extends AnsweredHandBackPorts {
  tracker: AnsweredHandBackPorts["tracker"] &
    Pick<IssueTracker, "listNeedsTriage" | "moveOutOfTriage" | "comment" | "blockOnIfOpen">;
  triageJudge: TriageJudge;
  clock: Clock;
}

/** What the sweep did to a ticket: moved it to a destination, or linked a blocker. */
export type TriageAction = TriageDestination | { blockedBy: IssueReference };

/** `action` as the Decision comment and the loop summary both word it. */
export function triageActionText(action: TriageAction): string {
  return typeof action === "string" ? action : `blocked by ${action.blockedBy.repo}#${action.blockedBy.number}`;
}

/** One forced item the sweep applied: what was done to the ticket, and the fact that forced it. */
export interface AppliedTriage {
  ticket: Ticket;
  action: TriageAction;
  fact: string;
}

/** What a triage sweep of one project came to. */
export interface TriageSweepOutcome {
  repo: RepoSlug;
  applied: AppliedTriage[];
  /** Tickets with decision-shaped comments it ignored because the developer did not write them, by author. */
  ignoredDecisions?: { ticket: Ticket; authors: Login[] }[];
  /** Tickets left unjudged because another account opened them, new or changed since the last sweep. */
  unjudged?: { ticket: Ticket; author: Login }[];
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
 * and grants `turboable` only when it returns an answered hand-back on a turbo
 * project (`returnAnsweredHandBacks`): otherwise a person does. Never throws.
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
      if (!isRepoOwner(repo, candidate.author)) {
        // Not the developer's ticket: never judged. Recorded like a fork, so
        // it is named once and again only when it changes.
        (outcome.unjudged ??= []).push({ ticket: candidate.ticket, author: candidate.author ?? GHOST_LOGIN });
        forks.set(candidate.ticket.number, candidate.updatedAt);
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
          // Recorded before the comment, so a comment that fails still leaves
          // the move in the summary standup reads.
          outcome.applied.push(applied);
          if (typeof applied.action !== "string") {
            // The edge and the comment bump `updatedAt`: judged once from here.
            forks.set(candidate.ticket.number, ports.clock.now());
          }
          await comment(ports, applied);
        }
      } catch (error: unknown) {
        outcome.error = errorMessage(error);
      }
    }
    await returnAnsweredHandBacks(ports, repo, async (applied) => {
      outcome.applied.push(applied);
      await comment(ports, applied);
    }, (ticket, authors) => {
      (outcome.ignoredDecisions ??= []).push({ ticket, authors });
    });
    if (forks.size > 0 || judged.size > 0) {
      state.recordTriageJudged(repo, forks);
    }
  } catch (error: unknown) {
    outcome.error = errorMessage(error);
  }
  return outcome;
}

/**
 * Applies `verdict` to `candidate`, without the decision comment; what it
 * applied, or `undefined` for a fork. A ticket with an open blocker is never
 * forced ready, and one cannot be its own blocker.
 */
async function apply(
  ports: TriageSweepPorts,
  candidate: TriageCandidate,
  verdict: TriageVerdict,
): Promise<AppliedTriage | undefined> {
  const { ticket } = candidate;
  switch (verdict.kind) {
    case "ready-for-agent":
      if (candidate.openBlockers.length > 0) {
        return undefined;
      }
      return moveTo(ports, ticket, "ready-for-agent", verdict.fact);
    case "ready-for-human":
      return moveTo(ports, ticket, "ready-for-human", verdict.fact);
    case "blocked-by": {
      // A blocker already linked, or no longer open, forces nothing.
      const linked = verdict.blocker;
      if (linked.repo === ticket.repo && linked.number === ticket.number) {
        return undefined;
      }
      if (candidate.openBlockers.some(({ repo, number }) => repo === linked.repo && number === linked.number)) {
        return undefined;
      }
      if (!(await ports.tracker.blockOnIfOpen(ticket, linked))) {
        return undefined;
      }
      return { ticket, action: { blockedBy: { repo: linked.repo, number: linked.number } }, fact: verdict.fact };
    }
    default:
      return undefined;
  }
}

/** Moves `ticket` out of `needs-triage` into `destination`. */
async function moveTo(
  ports: TriageSweepPorts,
  ticket: Ticket,
  destination: TriageDestination,
  fact: string,
): Promise<AppliedTriage> {
  await ports.tracker.moveOutOfTriage(ticket, destination);
  return { ticket, action: destination, fact };
}

/** Posts the decision comment, in the form standup writes it. */
async function comment(ports: TriageSweepPorts, { ticket, action, fact }: AppliedTriage): Promise<void> {
  const date = ports.clock.now().toISOString().slice(0, 10);
  await ports.tracker.comment(
    ticket,
    `Decision (standup, ${date}): ${triageActionText(action)}, because ${fact}.`,
  );
}
