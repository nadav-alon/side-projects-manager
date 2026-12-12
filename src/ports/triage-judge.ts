import type { IssueReference, Ticket } from "./issue-tracker.ts";

/** What the triage sweep's judge reads of one `needs-triage` ticket. */
export interface TriageSubject {
  ticket: Ticket;
  /** The ticket's own body. */
  body: string;
  /** Every comment on the ticket, oldest first. */
  comments: readonly string[];
  /** The open blockers the ticket already has an edge to. */
  openBlockers: readonly IssueReference[];
}

/**
 * What the judge found of a `needs-triage` ticket. Everything but `fork` is
 * forced: the ticket's own facts leave a single action, and `fact` names the
 * fact that forced it, in one clause that follows "because".
 */
export type TriageVerdict =
  | { kind: "fork" }
  | { kind: "ready-for-agent"; fact: string }
  | { kind: "ready-for-human"; fact: string }
  | { kind: "blocked-by"; blocker: IssueReference; fact: string };

/**
 * Judges a `needs-triage` ticket as standup's forced items do
 * (`.claude/skills/standup/SKILL.md`, §3): answers the one action its facts
 * force, or `fork` when anything else is live. Closing a ticket is never a
 * verdict. When unsure, `fork`.
 *
 * A port because the judge is a cheap model, called outside any sandbox run.
 */
export interface TriageJudge {
  judge(subject: TriageSubject): Promise<TriageVerdict>;
}
