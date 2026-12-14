import { errorMessage } from "./error-message.ts";
import type { ContentEdit, IssueTracker, OpenIssues, RepoSlug, Ticket } from "./ports/index.ts";
import { ticketReference } from "./ports/index.ts";

/** The verbs the sweep calls. */
export type ForeignEditSweepTracker = Pick<IssueTracker, "foreignEditSinceReady" | "handBack">;

/** One ticket the sweep handed back, and the edit that made it so. */
export interface ForeignEdit {
  ticket: Ticket;
  edit: ContentEdit;
}

/** What one scan's run of the sweep came to over one project's listing. */
export interface ForeignEditSweepOutcome {
  repo: RepoSlug;
  handedBack: ForeignEdit[];
}

/** The comment a ticket is handed back with: the edit, named, and how the developer approves it. */
export function foreignEditComment({ by, at }: ContentEdit): string {
  return [
    `Not run: this ticket's title or body was last edited by ${by === null ? "an account GitHub no longer has" : `@${by}`} at ${at.toISOString()}, after it was labelled ready-for-agent.`,
    "What a run works is what the developer approved. Read the edit, then relabel the ticket ready-for-agent to approve it as it now reads.",
  ].join("\n\n");
}

/**
 * Hands back each eligible ticket in `open` whose title or body was last
 * edited by an account other than the developer after it was labelled
 * ready-for-agent: a comment naming the edit, and a move to ready-for-human,
 * so no run starts on it. `cleared` holds the tickets an earlier scan of the
 * invocation already found unedited, which are not read again for the rest of
 * it: an edit made after that scan, before a later scan selects the ticket,
 * goes unseen. That window is accepted — a scan runs just before its
 * selection, so it is small. A ticket the
 * tracker cannot be read or written for is left as it is, to be tried by the
 * next scan. Never throws.
 */
export async function foreignEditSweep(
  tracker: ForeignEditSweepTracker,
  repo: RepoSlug,
  open: OpenIssues,
  cleared: Set<string>,
): Promise<ForeignEditSweepOutcome> {
  const outcome: ForeignEditSweepOutcome = { repo, handedBack: [] };
  for (const { ticket, author } of open.issues.filter(({ eligible }) => eligible)) {
    const key = ticketReference(ticket);
    if (cleared.has(key)) {
      continue;
    }
    try {
      const edit = await tracker.foreignEditSinceReady(ticket, author);
      if (edit === undefined) {
        cleared.add(key);
        continue;
      }
      if ((await tracker.handBack(ticket, foreignEditComment(edit))) === "handed-back") {
        outcome.handedBack.push({ ticket, edit });
      }
    } catch (error: unknown) {
      console.warn(`Could not check ${key} for an edit since it was labelled: ${errorMessage(error)}`);
    }
  }
  return outcome;
}
