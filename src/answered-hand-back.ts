import { errorMessage } from "./error-message.ts";
import type { Clock, IssueTracker, Login, Store } from "./ports/index.ts";
import { grantTurboable } from "./grant.ts";
import { READY_FOR_HUMAN_LABEL, ticketKey, ticketReference, type RecordedDiscovery, type RepoSlug, type Ticket } from "./ports/index.ts";
import type { AppliedTriage } from "./triage-sweep.ts";

/** The verbs the step calls, narrowed to what it needs. */
export interface AnsweredHandBackPorts {
  tracker: Pick<IssueTracker, "listOpenIssues" | "hasDeveloperDecisionSince" | "ignoredDecisionAuthorsSince" | "returnHandedBack" | "labelGranted">;
  store: Pick<Store, "loadRecordedDiscoveries" | "recordDiscoveries" | "dropDiscoveries" | "loadRegistry" | "loadState" | "saveState">;
  clock: Clock;
}

/**
 * Returns to `ready-for-agent` each handed-back ticket of `repo` whose
 * recorded correction or clarification a `Decision (developer, …)` comment
 * has answered since the discovery was filed, and drops those recorded
 * discoveries. A prerequisite or a suggestion hands nothing back, so neither
 * counts, and neither is dropped. A ticket the listing does not show open and
 * `ready-for-human`, cut off or not, is left for a sweep that can tell. On a turbo project it is granted
 * `turboable` first, as standup grants. Never throws: a ticket that fails
 * is warned about and tried again next sweep.
 *
 * Reports to `onIgnored` each ticket with decision-shaped comments the
 * developer did not write, by their authors and never their text.
 *
 * Awaits `onApplied` with each ticket it returned, after its discoveries are
 * dropped, so a failing `onApplied` cannot strand them.
 */
export async function returnAnsweredHandBacks(
  ports: AnsweredHandBackPorts,
  repo: RepoSlug,
  onApplied: (applied: AppliedTriage) => Promise<void>,
  onIgnored: (ticket: Ticket, authors: Login[]) => void = () => {},
): Promise<void> {
  try {
    const all = (await ports.store.loadRecordedDiscoveries()).filter((discovery) => discovery.repo === repo);
    const recorded = all.filter(({ kind }) => kind === "correction" || kind === "clarification");
    if (recorded.length === 0) {
      return;
    }
    const open = await ports.tracker.listOpenIssues(repo);
    const turbo = (await ports.store.loadRegistry()).some((project) => project.repo === repo && project.turbo);
    const byTicket = new Map<string, RecordedDiscovery[]>();
    for (const discovery of recorded) {
      byTicket.set(ticketKey(discovery), [...(byTicket.get(ticketKey(discovery)) ?? []), discovery]);
    }
    for (const discoveries of byTicket.values()) {
      const [first] = discoveries;
      const issue = open.issues.find(
        ({ ticket, labels }) => ticket.number === first?.number && labels.includes(READY_FOR_HUMAN_LABEL),
      );
      if (first === undefined || issue === undefined) {
        continue;
      }
      try {
        const filedAt = new Date(Math.min(...discoveries.map(({ filedAt: at }) => at.getTime())));
        const answered = await ports.tracker.hasDeveloperDecisionSince(issue.ticket, filedAt);
        await reportIgnored(ports, issue.ticket, filedAt, onIgnored);
        if (!answered) {
          continue;
        }
        // Granted first, as standup does, so the ticket is never ready without it.
        if (turbo) {
          await grantTurboable(ports, ports.tracker, issue.ticket);
        }
        await ports.tracker.returnHandedBack(issue.ticket);
        // Only the answered ones: the store drops by ticket, so the rest are kept again.
        await ports.store.dropDiscoveries([issue.ticket]);
        await ports.store.recordDiscoveries(
          all.filter((discovery) => ticketKey(discovery) === ticketKey(first) && !discoveries.includes(discovery)),
        );
        await onApplied({
          ticket: issue.ticket,
          action: "ready-for-agent",
          fact: `a Decision (developer) comment by the repo owner answers its recorded ${first.kind}`,
        });
      } catch (error: unknown) {
        console.warn(`Could not return ${ticketReference(issue.ticket)} to ready-for-agent: ${errorMessage(error)}`);
      }
    }
  } catch (error: unknown) {
    console.warn(`Could not return the answered hand-backs of ${repo}: ${errorMessage(error)}`);
  }
}

/** Reports the accounts whose decision comments were ignored; a read that fails is warned about and reports none, never stopping the return. */
async function reportIgnored(
  ports: AnsweredHandBackPorts,
  ticket: Ticket,
  since: Date,
  onIgnored: (ticket: Ticket, authors: Login[]) => void,
): Promise<void> {
  try {
    const ignored = await ports.tracker.ignoredDecisionAuthorsSince(ticket, since);
    if (ignored.length > 0) {
      onIgnored(ticket, ignored);
    }
  } catch (error: unknown) {
    console.warn(`Could not name the ignored decision comments of ${ticketReference(ticket)}: ${errorMessage(error)}`);
  }
}
