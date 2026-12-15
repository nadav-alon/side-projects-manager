import { isAppName, type AppName } from "./app-name.ts";
import { isIssueNumber, type IssueNumber } from "./issue-number.ts";
import { isModelName, type ModelName } from "./model-name.ts";
import { isReleaseTag, type ReleaseTag } from "./release-tag.ts";
import { pullRequestNumber, type PullRequestUrl } from "./pull-request-url.ts";
import type { Login } from "./login.ts";
import { isRepoOwner, isRepoSlug, sameRepo, type RepoSlug } from "./repo-slug.ts";
import { isSize, largerSize, type Size } from "./size.ts";
import {
  type GrantLabel,
  type GrantRecord,
  LIVE_WRITE_LABEL,
  type RunSpan,
  TURBOABLE_LABEL,
  grantMatches,
  runSpanCovers,
} from "./store.ts";
import type { TicketPriority } from "./ticket-priority.ts";

export { LIVE_WRITE_LABEL, TURBOABLE_LABEL };

/**
 * Whether `labels` include `name`, matched without regard to case, as GitHub
 * matches label names. What `carriesReadyForAgent` and `carriesSupertaskLabel`
 * both check, so the case rule is said once.
 */
export function carriesLabel(labels: Iterable<string>, name: string): boolean {
  for (const label of labels) {
    if (label.toLowerCase() === name) {
      return true;
    }
  }
  return false;
}

/**
 * The triage label that makes a ticket eligible, as `docs/agents/triage-labels.md`
 * spells it. The one place the literal lives; every adapter reads it from here.
 */
export const READY_FOR_AGENT_LABEL = "ready-for-agent";

/**
 * Whether `labels` include ready-for-agent — what makes an issue eligible.
 * Beside the port so the real tracker and the fake read eligibility alike.
 */
export function carriesReadyForAgent(labels: Iterable<string>): boolean {
  return carriesLabel(labels, READY_FOR_AGENT_LABEL);
}

/**
 * The triage label a ticket carries once it is the developer's again, as
 * `docs/agents/triage-labels.md` spells it.
 */
export const READY_FOR_HUMAN_LABEL = "ready-for-human";

/**
 * What `IssueTracker.handBack` found: the ticket was open, so it was
 * commented on and relabelled, or it was already closed, so it was left
 * exactly as it is.
 */
export type HandBackOutcome = "handed-back" | "already-closed";

/**
 * The triage label a freshly discovered ticket is born with, as
 * `docs/agents/triage-labels.md` spells it: the maintainer, not the loop,
 * decides whether it ever becomes ready-for-agent.
 */
export const NEEDS_TRIAGE_LABEL = "needs-triage";

/**
 * The triage label that waits on the reporter, as `docs/agents/triage-labels.md`
 * spells it. The one place the literal lives.
 */
export const NEEDS_INFO_LABEL = "needs-info";

/**
 * The label a skill applies on its own to an issue that needs a grilling
 * before it can be specified. The one place the literal lives.
 */
export const NEEDS_GRILLING_LABEL = "needs-grilling";

/**
 * The label a freshly discovered ticket is born with, beside
 * `NEEDS_TRIAGE_LABEL`: it says the ticket is new work rather than a report
 * against existing behavior. The one place the literal lives.
 */
export const ENHANCEMENT_LABEL = "enhancement";

/**
 * What `IssueTracker.createDiscoveredTicket` opens a ticket from: a title
 * and body the caller supplies, whether the ticket it names should be
 * blocked by the new one, and whether the new ticket is itself a **ready
 * discovery**. `blocking` absent or false opens the ticket with no edge at
 * all; `ready` absent or false opens it needs-triage and enhancement.
 *
 * `ready` is the caller's own decision, already weighed against
 * `discovery-routing.ts`'s bar (an agent-brief body, and the chain guard) —
 * this request carries only the answer, not the discovery's `ready` flag
 * or its body, so a caller that skipped that check cannot open a ready
 * ticket by accident.
 *
 * Not itself a `Ticket` — nothing has been opened yet — so it is named for
 * the glossary's own **Discovery**, the thing the caller is reporting. Named
 * `DiscoveredTicketRequest` rather than `Discovery` itself so it does not
 * collide with `./discovery.ts`'s `Discovery` — the sandbox's own shape for
 * what a run's agent found — which a caller routing one into the other needs
 * in scope at once.
 */
export interface DiscoveredTicketRequest {
  title: string;
  body: string;
  blocking?: boolean;
  /**
   * The ticket the new one is also a sub-issue of, besides whatever edge
   * `blocking` gives it: the supertask a spec review run's discovery is
   * about, so its sub-issue count cannot read all closed while the review's
   * follow-up is open. Absent opens no sub-issue link.
   */
  subIssueOf?: Ticket;
  ready?: boolean;
}

/**
 * The body a discovered ticket carries: `body`, followed by a line naming
 * the ticket it was discovered while working, so the discovery reads in
 * context wherever it later surfaces.
 *
 * Beside the verb that opens one rather than in the adapter, so the real
 * tracker and the fake write the same body.
 */
export function discoveredBody(ticket: Ticket, body: string): string {
  return `${body}\n\n${discoveredLine(ticket)}`;
}

/** The line `discoveredBody` ends a discovery's body with, naming `ticket`. */
function discoveredLine(ticket: Ticket): string {
  return `Discovered while working #${ticket.number}.`;
}

/**
 * Whether `body` is one `discoveredBody` wrote for `ticket`: carries its
 * line, with the number ending there rather than running on into a longer
 * one (#7 is not #70). The one place the line is read back, beside the one
 * that writes it.
 */
export function isDiscoveredWhileWorking(body: string, ticket: Ticket): boolean {
  return body.includes(discoveredLine(ticket));
}

/**
 * An open issue already filed as a discovery against a target ticket: the
 * number and title a later run is shown, so it does not file the same thing
 * again. See `IssueTracker.listOpenDiscoveredTickets`.
 */
export interface DiscoveredTicketSummary {
  number: IssueNumber;
  title: string;
}

/**
 * What a label starts with when it is a model label, per `CONTEXT.md`: the
 * rest of the label is the model's name. The one place the literal lives.
 */
export const MODEL_LABEL_PREFIX = "model:";

/**
 * What a label starts with when it is a size label, per `CONTEXT.md`: the
 * rest of the label names one of the four recognised sizes. The one place
 * the literal lives.
 */
export const SIZE_LABEL_PREFIX = "size:";

/**
 * Every label in `labels` starting with `prefix`, matched without regard to
 * case the way GitHub matches label names, paired with what follows the
 * prefix — kept in the case it was written, since folding that further is
 * each prefix's own rule to apply. What `modelLabelOf` and `sizeLabelOf`
 * both filter their labels down to before applying their own.
 */
function labelsWithPrefix(
  labels: Iterable<string>,
  prefix: string,
): Array<{ label: string; value: string }> {
  const matches: Array<{ label: string; value: string }> = [];
  for (const label of labels) {
    if (label.toLowerCase().startsWith(prefix)) {
      matches.push({ label, value: label.slice(prefix.length) });
    }
  }
  return matches;
}

/**
 * What a ticket's model labels say, where it carries any: one model by name,
 * several that disagree, or a label whose name no run could be handed. Absent
 * from a ticket that names no model.
 *
 * `conflicting` still carries every name, in label order, and each label as
 * written, so a hand-back can quote the labels the ticket actually carries.
 * `unusable` carries each model label
 * whose name `isModelName` refuses — a bare `model:`, a name with a space in
 * it, one that reads as an option — as written, so a hand-back can quote it.
 * It wins over the other two: the developer asked for a model, and running
 * the ticket on another one is not what they asked for. Whether to work
 * either kind of ticket is the loop's decision; the tracker only reports it.
 */
export type ModelLabel =
  | { kind: "named"; name: ModelName }
  | {
      kind: "conflicting";
      names: readonly ModelName[];
      labels: readonly string[];
    }
  | { kind: "unusable"; labels: readonly string[] };

/**
 * The model label a ticket carrying `labels` declares, or undefined where it
 * names no model.
 *
 * Beside the port rather than in an adapter, so the real tracker and the fake
 * read labels identically. The prefix is matched without regard to case, the
 * way GitHub matches label names, so `Model:opus` is a model label too; the
 * name after it is kept as written.
 */
export function modelLabelOf(labels: Iterable<string>): ModelLabel | undefined {
  const names: ModelName[] = [];
  const named: string[] = [];
  const unusable: string[] = [];
  for (const { label, value } of labelsWithPrefix(labels, MODEL_LABEL_PREFIX)) {
    if (isModelName(value)) {
      names.push(value);
      named.push(label);
    } else {
      unusable.push(label);
    }
  }

  if (unusable.length > 0) {
    return { kind: "unusable", labels: unusable };
  }
  const [name, ...others] = names;
  if (name === undefined) {
    return undefined;
  }
  return others.length === 0
    ? { kind: "named", name }
    : { kind: "conflicting", names, labels: named };
}

/**
 * What a ticket's size labels say, where it carries any: one recognised
 * size, or a label whose name none of the four recognised sizes match.
 * Absent from a ticket that names no size — an unsized ticket, per
 * `CONTEXT.md`'s "Size label".
 *
 * `unusable` carries each size label whose name `isSize` refuses — as
 * written, so a hand-back can quote it. It wins even beside a recognised
 * size: the developer named a size, and running the ticket unsized or under
 * the other size is not what they asked for. Two recognised sizes are not an
 * error the same way: overestimating is the safe direction, so the larger
 * one counts instead.
 */
export type SizeLabel =
  | { kind: "declared"; size: Size }
  | { kind: "unusable"; labels: readonly string[] };

/**
 * The size label a ticket carrying `labels` declares, or undefined where it
 * names no size.
 *
 * Beside the port rather than in an adapter, so the real tracker and the fake
 * read labels identically. The prefix is matched without regard to case, the
 * way `modelLabelOf` matches `MODEL_LABEL_PREFIX`, and so is the size itself:
 * `size:s` and `size:S` declare the same size. Unlike a model name, which is
 * open-ended and so passed through as written, a size is one of four known
 * spellings with no meaning in its case — folding it here, before `isSize`
 * ever sees it, is what lets `isSize` stay the strict, exact check the rest
 * of the codebase can rely on.
 */
export function sizeLabelOf(labels: Iterable<string>): SizeLabel | undefined {
  const declared: Size[] = [];
  const unusable: string[] = [];
  for (const { label, value } of labelsWithPrefix(labels, SIZE_LABEL_PREFIX)) {
    const candidate = value.toUpperCase();
    if (isSize(candidate)) {
      declared.push(candidate);
    } else {
      unusable.push(label);
    }
  }

  if (unusable.length > 0) {
    return { kind: "unusable", labels: unusable };
  }
  const [first, ...rest] = declared;
  if (first === undefined) {
    return undefined;
  }
  return { kind: "declared", size: rest.reduce(largerSize, first) };
}

/**
 * The pull request a ticket is bound to, and why: `review` binds a review
 * ticket to the draft it was opened to review; `apply-review` binds an
 * apply-review ticket to the draft the apply-review workflow asks the loop to
 * revise; `rebase` binds a rebase ticket to the pull request, draft or ready,
 * the `/rebase` workflow asks the loop to put back on top of its base
 * branch. Each names the one thing a run cannot work out for itself, since
 * the sandbox's clone has no GitHub remote to infer it from.
 *
 * `kind` names the three pull-request-bound kinds explicitly, rather than
 * `Exclude<TicketKind, "implementation">`: a spec review ticket is not bound
 * to a pull request either, so that shorthand would wrongly admit it too.
 */
export interface PullRequestBinding {
  kind: "review" | "apply-review" | "rebase";
  url: PullRequestUrl;
}

/**
 * An issue in a project's own repo that the loop may work on.
 *
 * `pullRequest` is what tells a review, an apply-review or a rebase ticket
 * from an implementation ticket, and the three apart from each other: present
 * only on those three kinds, its `kind` names which, and its `url` names the
 * draft pull request the ticket is bound to. Absent on every implementation
 * ticket, which is what selection reads to choose which kind of run to
 * start.
 *
 * `supertask` is the fact `isSupertask` reads: whether the ticket carries the
 * supertask label, from that same listing. Declared, not inferred — per
 * `CONTEXT.md`'s "Supertask", a ticket's sub-issue count says nothing about
 * whether it is a container. Absent, never `false`, where it carries none.
 *
 * `specReview` is the fact `isSpecReviewTicket` reads alongside `pullRequest`:
 * whether the ticket carries the spec review label, from that same listing.
 * Read only where `pullRequest` is absent — a pull-request-bound ticket's own
 * kind always wins, per `ticketKind`. Absent, never `false`, where it carries
 * none.
 *
 * `uxReview` is the fact `isUxReviewTicket` reads, as `specReview` is for a spec
 * review: whether the ticket carries the ux-review label, read only where
 * `pullRequest` is absent. Absent, never `false`, where it carries none.
 *
 * `designReview` is the fact `isDesignReviewTicket` reads, as `uxReview` is for a
 * ux review: whether the ticket carries the design-review label, read only where
 * `pullRequest` is absent. Absent, never `false`, where it carries none.
 *
 * `openBlockers` is the fact `isBlocked` reads: how many of the tickets
 * marked as blocking this one are still open, from that same listing. Absent
 * or zero means nothing open blocks it.
 *
 * `modelLabel` is what the ticket's own model labels say, read from that same
 * listing on every call, so a label changed since yesterday is what today
 * reads. Absent means the ticket names no model. A review ticket reads its
 * own labels, never its parent's.
 *
 * `priority` is the level its own priority label names, from that same
 * listing. Absent means it carries none.
 *
 * `sizeLabel` is what the ticket's own size labels say, read from that same
 * listing on every call. Absent means the ticket names no size — an unsized
 * ticket, per `CONTEXT.md`'s "Size label". A review ticket reads its own
 * labels, never its parent's, and never inherits a size from it.
 *
 * `readyDiscovery` is the fact the chain guard reads: whether the ticket
 * carries the ready discovery label, from that same listing — per
 * `CONTEXT.md`'s "Ready discovery", it was itself born from a ready
 * discovery, so a discovery filed while working it may not declare itself
 * ready in turn. Absent, never `false`, where it carries none.
 */
export interface Ticket {
  /** The project the ticket lives in. */
  repo: RepoSlug;
  number: IssueNumber;
  title: string;
  pullRequest?: PullRequestBinding;
  supertask?: true;
  specReview?: true;
  uxReview?: true;
  designReview?: true;
  openBlockers?: number;
  modelLabel?: ModelLabel;
  priority?: TicketPriority;
  sizeLabel?: SizeLabel;
  readyDiscovery?: true;
  /**
   * Set when the ticket is an `enhancement` with no parent: the only kind
   * whose implementation run is asked for an announcement.
   */
  announceable?: true;
}

/**
 * `ticket` as GitHub autolinks it from any repo: `owner/repo#12`. A bare
 * `#12` — or `owner/repo #12`, spaced — links to issue 12 of whichever repo
 * the text is posted in, so any text naming a ticket another repo may hold
 * names it this way.
 */
export function ticketReference(ticket: Pick<Ticket, "repo" | "number">): string {
  return `${ticket.repo}#${ticket.number}`;
}

/**
 * Reads `owner/repo#n` — the shape `ticketReference` writes — as the ticket
 * it names. Throws naming `text` when it is not one.
 */
export function parseTicketReference(text: string): IssueReference {
  const match = /^([^#\s]+)#(\d+)$/.exec(text);
  const repo = match?.[1];
  const number = Number(match?.[2]);
  if (repo === undefined || !isRepoSlug(repo) || !isIssueNumber(number)) {
    throw new Error(`Not a ticket reference, as owner/repo#n: ${JSON.stringify(text)}`);
  }
  return { repo, number };
}

/**
 * An issue named elsewhere — a prerequisite discovery's own body, most
 * commonly, per `CONTEXT.md`'s "Discovery" — by repo and number alone, never
 * as a full `Ticket`: nothing else about it is known or needed. `repo` may be
 * `ticket`'s own, where the discovery named a bare `#n`, or another
 * project's, where it named the full `owner/repo#n` `ticketReference` itself
 * would produce.
 */
export interface IssueReference {
  repo: RepoSlug;
  number: IssueNumber;
}

/**
 * Whether an open ticket still blocks `ticket`, per `CONTEXT.md`'s "Blocked
 * ticket": its work builds on work not yet done, so a run started now would
 * build on nothing. The tracker only reports the count; this is the judgment
 * selection makes from it.
 */
export function isBlocked(ticket: Ticket): boolean {
  return (ticket.openBlockers ?? 0) > 0;
}

/**
 * The label that declares a ticket a supertask, per `CONTEXT.md`'s
 * "Supertask" and as `docs/agents/triage-labels.md` spells it. The one place
 * the literal lives; every adapter reads it from here.
 */
export const SUPERTASK_LABEL = "supertask";

/**
 * Whether `labels` include the supertask label. Beside the port so the real
 * tracker and the fake read it alike.
 */
export function carriesSupertaskLabel(labels: Iterable<string>): boolean {
  return carriesLabel(labels, SUPERTASK_LABEL);
}

/**
 * One edit of a ticket's title or body, by the account that made it — `null`
 * for an account GitHub no longer has.
 */
export interface ContentEdit {
  by: Login | null;
  at: Date;
}

/**
 * The edit that makes a ticket something other than what the developer
 * approved: the last edit in `edits` (any order) when `by` is not the
 * developer, who owns `repo`, and it came after `readyAt`, the instant
 * `ready-for-agent` was last applied. Undefined where the last edit is the
 * developer's, where there is none after the label, or where `readyAt` is
 * unknown — a ticket never labelled has nothing approved to differ from.
 * Relabelling puts `readyAt` after the edit, which is how the developer
 * approves it as it now reads.
 */
export function foreignEditSinceReady(
  repo: RepoSlug,
  readyAt: Date | undefined,
  edits: readonly ContentEdit[],
): ContentEdit | undefined {
  if (readyAt === undefined) {
    return undefined;
  }
  const last = [...edits].sort((a, b) => a.at.getTime() - b.at.getTime()).at(-1);
  return last !== undefined &&
    last.at.getTime() > readyAt.getTime() &&
    !isRepoOwner(repo, last.by)
    ? last
    : undefined;
}

/** Whether a label timeline event added or removed the label. */
export type LabelAction = "labeled" | "unlabeled";

/**
 * One `labeled` or `unlabeled` event from an issue's own label timeline —
 * what {@link IssueTracker.wasTurboableAt} replays in place of an issue's
 * current labels, since whether a label is on an issue right now says
 * nothing about whether it was there at some earlier instant.
 */
export interface LabelTimelineEvent {
  label: string;
  action: LabelAction;
  at: Date;
}

/**
 * The most recent `label` event at or before `instant`, replaying `events` —
 * that issue's full label timeline, in any order — up to and including
 * `instant`. Undefined where none match. A tie on `at` goes to whichever of
 * the tied events sorts last, which is whichever came last in `events` —
 * `Array.prototype.sort` is stable.
 * Matched without regard to case, the way every other label here is.
 */
function mostRecentLabelEvent(
  events: readonly LabelTimelineEvent[],
  label: string,
  instant: Date,
): LabelTimelineEvent | undefined {
  return events
    .filter(
      (event) =>
        event.label.toLowerCase() === label.toLowerCase() &&
        event.at.getTime() <= instant.getTime(),
    )
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .at(-1);
}

/**
 * Whether `label` was present on an issue at `instant`, replaying `events` —
 * that issue's full label timeline, in any order — up to and including
 * `instant`. The most recent matching event at or before `instant` decides
 * it, so a label added after `instant`, or added and then removed again
 * before it, both answer `false`; a label added and never removed answers
 * `true`.
 * Matched without regard to case, the way every other label here is.
 *
 * Beside the port so the real tracker's own timeline read and the fake
 * replay the same events the same way.
 */
export function labelWasPresentAt(
  events: readonly LabelTimelineEvent[],
  label: string,
  instant: Date,
): boolean {
  return mostRecentLabelEvent(events, label, instant)?.action === "labeled";
}

/**
 * Whether `grantConsentAt` found consent, and, when it did not, why:
 * `"never-labeled"` when `turboable` never had a `labeled` event in the
 * ticket's timeline at all — nobody ever granted it — told apart from
 * `"not-labeled-in-time"`, where a `labeled` event exists but the one at or
 * before `instant` isn't it — added too late, or added and removed again
 * before `instant` — and `"inside-run-span"`, where the timeline grants it
 * but the run-span check rejects it. A caller's own "not turboable" reason
 * reads `"never-labeled"` as no grant to report at all, and the other two as
 * a grant it declined, worth naming.
 */
export type GrantConsent =
  | { readonly consented: true }
  | {
      readonly consented: false;
      readonly reason: "never-labeled" | "not-labeled-in-time" | "inside-run-span";
    };

/**
 * The `GrantConsent` `ticket` had at `instant`, replaying `events` —
 * its full label timeline — and checking the granting event against
 * `spans`, every run span recorded for any ticket. Per `CONTEXT.md`'s
 * "Turboable", the timeline check alone (`labelWasPresentAt`) and stripping
 * `turboable` from every ticket the manager opens cover two gaps, but not a
 * third: a run on one ticket, posting with the developer's own identity, can
 * label a *different*, not-yet-run ticket `turboable` before that ticket's
 * own run starts, which a timeline check alone cannot tell from a human's
 * grant.
 *
 * Consent holds only where both are true:
 * 1. `turboable` was present at `instant`, the same rule as `labelWasPresentAt`.
 * 2. The latest `labeled` event for `turboable` at or before `instant` —
 *    the grant — falls inside no run span of any ticket in any project: a
 *    run in another project posts with the same identity, so its span counts
 *    as much as one in `ticket`'s own repo.
 *
 * A grant inside a run span still counts when `grants` carries a record for
 * `ticket` within `GRANT_MATCH_WINDOW` of that granting event (ADR 0012):
 * the record is host-only, so no run could have written it. A grant outside
 * every span needs none, and `grants` is consulted for no other check.
 *
 * Whether a span falls inside `instant` is `runSpanCovers`'s call, bounds and
 * all — including `ticket`'s own span: a grant at exactly its own
 * `startedAt` is rejected.
 *
 * Beside the port, like `labelWasPresentAt`, so the real tracker and the
 * fake apply the very same rule to the events and spans each replays.
 */
export function turboableConsentAt(
  ticket: Ticket,
  events: readonly LabelTimelineEvent[],
  instant: Date,
  spans: readonly RunSpan[],
  grants: readonly GrantRecord[] = [],
): GrantConsent {
  return grantConsentAt(TURBOABLE_LABEL, ticket, events, instant, spans, grants);
}

/**
 * The `GrantConsent` rule for any `GrantLabel`: `turboableConsentAt`
 * is this for `turboable`, and `live-write` is read with exactly the same
 * timing, run-span and grant-record rules. A grant record only vouches for
 * the label it names.
 */
export function grantConsentAt(
  label: GrantLabel,
  ticket: Ticket,
  events: readonly LabelTimelineEvent[],
  instant: Date,
  spans: readonly RunSpan[],
  grants: readonly GrantRecord[] = [],
): GrantConsent {
  const grant = mostRecentLabelEvent(events, label, instant);
  if (grant?.action !== "labeled") {
    const everLabeled = events.some(
      (event) => event.label.toLowerCase() === label.toLowerCase() && event.action === "labeled",
    );
    return { consented: false, reason: everLabeled ? "not-labeled-in-time" : "never-labeled" };
  }
  const insideSpan = spans.some((span) => runSpanCovers(span, grant.at));
  return insideSpan && !grantMatches(grants, ticket, grant.at, label)
    ? { consented: false, reason: "inside-run-span" }
    : { consented: true };
}

/**
 * The label that declares a ticket a spec review, per `CONTEXT.md`'s "Spec
 * review ticket" and as `docs/agents/triage-labels.md` spells it. The one
 * place the literal lives; every adapter reads it from here.
 */
export const SPEC_REVIEW_LABEL = "spec-review";

/**
 * Whether `labels` include the spec review label. Beside the port so the real
 * tracker and the fake read it alike.
 */
export function carriesSpecReviewLabel(labels: Iterable<string>): boolean {
  return carriesLabel(labels, SPEC_REVIEW_LABEL);
}

/**
 * The label that declares a ticket a ux review, per `CONTEXT.md`'s "UX review
 * ticket". The one place the literal lives; every adapter reads it from here.
 */
export const UX_REVIEW_LABEL = "ux-review";

/**
 * Whether `labels` include the ux-review label. Beside the port so the real
 * tracker and the fake read it alike.
 */
export function carriesUxReviewLabel(labels: Iterable<string>): boolean {
  return carriesLabel(labels, UX_REVIEW_LABEL);
}

/**
 * The label that declares a ticket a design review, per `CONTEXT.md`'s "Design
 * review ticket". The one place the literal lives; every adapter reads it from here.
 */
export const DESIGN_REVIEW_LABEL = "design-review";

/**
 * Whether `labels` include the design-review label. Beside the port so the real
 * tracker and the fake read it alike.
 */
export function carriesDesignReviewLabel(labels: Iterable<string>): boolean {
  return carriesLabel(labels, DESIGN_REVIEW_LABEL);
}

/**
 * Whether a ticket with `labels`, and a parent or not, is one whose run is
 * asked for an announcement: an `enhancement` ticket with no parent.
 */
export function isAnnounceable(labels: Iterable<string>, hasParent: boolean): boolean {
  return !hasParent && carriesLabel(labels, ENHANCEMENT_LABEL);
}

/**
 * The label that marks a ticket as born from a ready discovery, per
 * `CONTEXT.md`'s "Ready discovery": what the chain guard reads to tell that
 * a ticket's own run declaring another discovery ready is one hop into a
 * chain of unreviewed work, so that discovery falls back to needs-triage.
 * Applied once, at creation, and never removed — even once the ticket's own
 * ready-for-agent comes off, the ticket's origin does not change. The one
 * place the literal lives; every adapter reads it from here.
 */
export const READY_DISCOVERY_LABEL = "ready-discovery";

/**
 * Whether `labels` include the ready discovery label. Beside the port so the
 * real tracker and the fake read it alike.
 */
export function carriesReadyDiscoveryLabel(labels: Iterable<string>): boolean {
  return carriesLabel(labels, READY_DISCOVERY_LABEL);
}

/**
 * Whether `ticket` is a supertask: declared by the supertask label, per
 * `CONTEXT.md`'s "Supertask", never inferred from its sub-issue count — a
 * container for its work rather than work of its own until the ticket
 * itself is closed.
 */
export function isSupertask(ticket: Ticket): boolean {
  return ticket.supertask === true;
}

/**
 * One sub-issue of a supertask, open or closed alike — what {@link
 * IssueTracker.listSubIssues} answers with. Per `CONTEXT.md`'s "Spec review
 * sweep", the guard that stops a supertask ever getting a second spec review
 * reads closed sub-issues on purpose: a spec review that closed is still a
 * sub-issue that existed, and only a read that sees it can tell "closed" from
 * "never opened".
 */
export interface SubIssue {
  ticket: Ticket;
  closed: boolean;
}

/** The two kinds of review of a project's UI, named by the label their tickets carry. */
export type UiReviewKind = typeof UX_REVIEW_LABEL | typeof DESIGN_REVIEW_LABEL;

/**
 * One review ticket of a {@link UiReviewKind}, open or closed. `createdAt` is
 * the instant it was filed; `closedAt` the instant it closed, absent while it
 * is open.
 */
export interface UiReviewTicketRecord {
  ticket: Ticket;
  createdAt: Date;
  closedAt?: Date;
  /** The app the review names on its `App: <name>` line; absent for a single-app project's. */
  app?: AppName;
}

/**
 * The app a review ticket's body names, or `undefined` where it names none.
 *
 * The line must be exactly `App: <name>` at the start of a line, with `App`
 * capitalised, a valid {@link AppName} after it and nothing else on the line.
 * `app: recipes`, `**App:** recipes` and `App: recipes (new)` name no app;
 * the review then counts for no app's series.
 */
export function reviewApp(body: string): AppName | undefined {
  const named = /^App:[ \t]*(\S+)[ \t]*$/m.exec(body)?.[1];
  return named !== undefined && isAppName(named) ? named : undefined;
}

/**
 * One open issue in a project, eligible or not, and the facts ticket priority
 * is worked out from.
 *
 * `ticket` is every fact the issue would carry as a ticket. Held rather than
 * inherited, so an issue that is not eligible cannot be handed anywhere a
 * ticket is asked for.
 *
 * `eligible` is whether it carries ready-for-agent: only an eligible issue is
 * a ticket selection may choose, but any open issue passes on its priority
 * label.
 *
 * `parent` is the number of the issue it is a sub-issue of, only where that
 * parent is in the same repo. Absent for an issue that is no one's sub-issue
 * and for one whose parent lives elsewhere, since neither passes anything on.
 *
 * `labels` are the names of every label it carries, as listed.
 *
 * `author` is the account that opened it; `null` for an account GitHub no
 * longer has.
 *
 * `openBlockers` are the still-open issues blocking it, each by repo and
 * number, in this repo or another, in the order the tracker lists them. Unlike
 * `openBlockerNumbers`, the ones elsewhere are named too.
 *
 * `openBlockerNumbers` are the numbers of the still-open issues blocking it in
 * the same repo, in the order the tracker lists them. Closed blockers and
 * blockers in other repos are left out; `openBlockers` still counts an open
 * one elsewhere, since it blocks the work all the same.
 */
export interface OpenIssue {
  ticket: Ticket;
  eligible: boolean;
  author: Login | null;
  parent?: IssueNumber;
  labels: readonly string[];
  openBlockers: readonly IssueReference[];
  openBlockerNumbers: readonly IssueNumber[];
}

/**
 * The numbers of the blockers in `repo` among `openBlockers`: how an adapter
 * fills `OpenIssue.openBlockerNumbers`, so it cannot drift from `openBlockers`.
 */
export function openBlockerNumbersIn(
  repo: RepoSlug,
  openBlockers: readonly IssueReference[],
): IssueNumber[] {
  return openBlockers
    .filter((blocker) => sameRepo(blocker.repo, repo))
    .map((blocker) => blocker.number);
}

/**
 * Every open issue one morning reads in a project, newest first, and whether
 * it is a truncated backlog — more open issues than the loop reads in one
 * morning, so `issues` holds only the newest of them.
 */
export interface OpenIssues {
  issues: OpenIssue[];
  truncated: boolean;
}

/**
 * One issue closed within the window {@link IssueTracker.listRecentlyClosedIssues}
 * reads, with the labels it carried when it closed, its parent where that is
 * in the same repo, and when it closed.
 */
export interface ClosedIssue {
  ticket: Ticket;
  labels: readonly string[];
  parent?: IssueNumber;
  closedAt: Date;
}

/**
 * One issue closed as completed, as the announcement sweep reads it: the
 * ticket (carrying `supertask` or `announceable` where it is one), its body,
 * when it closed, and whether a comment on it already opens with
 * `ANNOUNCEMENT_MARKER`.
 */
export interface AnnouncementCandidate {
  ticket: Ticket;
  body: string;
  closedAt: Date;
  announced: boolean;
}

/**
 * The issues closed as completed that the announcement sweep reads, oldest
 * first, and whether the read was cut off — more closed since the window's
 * start than one read keeps, so `candidates` holds only the oldest of them
 * and the rest wait for a read that starts at the last one's `closedAt`.
 */
export interface ClosedForAnnouncement {
  candidates: AnnouncementCandidate[];
  truncated: boolean;
}

/**
 * One open ticket carrying `needs-triage`, as the triage sweep reads it: the
 * ticket, the account that opened it, its body, the developer's comments on it
 * (oldest first; comments by any other account are never listed), the open
 * blockers it already has an edge to, and when it last changed — which a comment, a
 * label or an edit all move.
 */
export interface TriageCandidate {
  ticket: Ticket;
  /** The account that opened the ticket; `null` for an account GitHub no longer has. */
  author: Login | null;
  body: string;
  comments: readonly string[];
  openBlockers: readonly IssueReference[];
  updatedAt: Date;
}

/** The two labels a triage sweep moves a ticket to out of `needs-triage`. */
export type TriageDestination = "ready-for-agent" | "ready-for-human";

/**
 * Every issue closed within a window, newest first, and whether the read was
 * cut off — more closed in the window than one read keeps, so `issues` holds
 * only the newest of them.
 */
export interface RecentlyClosedIssues {
  issues: ClosedIssue[];
  truncated: boolean;
}

/**
 * One ticket that closed as completed with an announcement on it: the
 * ticket, the announcement's text (marker line left off) and when it closed.
 */
export interface LandedAnnouncement {
  ticket: Ticket;
  announcement: string;
  closedAt: Date;
}

/**
 * Every announcement landed within a window, newest first, and whether the
 * read was cut off — more closed in the window than one read keeps, so
 * `announcements` holds only those of the newest.
 */
export interface LandedAnnouncements {
  announcements: LandedAnnouncement[];
  truncated: boolean;
}

/**
 * One project's backlog as one morning reads it: its eligible tickets, and
 * whether it is a truncated backlog, so `tickets` holds only the eligible
 * among the newest open issues.
 */
export interface Backlog {
  tickets: Ticket[];
  truncated: boolean;
}

/** The backlog `open` holds: its eligible issues, each as the ticket it is. */
export function backlogIn(open: OpenIssues): Backlog {
  const tickets = open.issues
    .filter((issue) => issue.eligible)
    .map((issue) => issue.ticket);
  return { tickets, truncated: open.truncated };
}

/**
 * `ticket`'s own parent among `open` — see `OpenIssue.parent` — resolved to
 * the ticket it names. `undefined` where `ticket` is no one's sub-issue among
 * `open`, or where its parent's own number isn't there either: a truncated
 * backlog, most likely, or a parent already closed.
 *
 * The one lookup `discoveryTargetFor` (`discovery-routing.ts`) and
 * `implementationTicketFor` (`morning-run.ts`) both do for a pull request
 * ticket's parent, so the two read one open backlog the same way.
 */
export function parentTicketIn(open: OpenIssues, ticket: Ticket): Ticket | undefined {
  const parentNumber = open.issues.find(
    (issue) => issue.ticket.number === ticket.number,
  )?.parent;
  return parentNumber === undefined
    ? undefined
    : open.issues.find((issue) => issue.ticket.number === parentNumber)?.ticket;
}

/**
 * The ticket priority of each issue in `open` that has one, by issue number,
 * per `CONTEXT.md`'s "Ticket priority": the smallest of its own priority
 * label and that of every issue reaching it by stepping, in any mix, from a
 * parent to its sub-issues and from a blocked issue to its open blockers.
 * Never the other way. An issue absent from the map has no ticket priority.
 *
 * Only issues in `open` pass anything on: a parent or blocker number not
 * among them — closed, in another repo, or not read — contributes nothing.
 *
 * Labels are spread smallest level first, and an issue keeps the first level
 * that reaches it, so each issue is visited once and cycles end.
 */
export function ticketPrioritiesIn(
  open: OpenIssues,
): ReadonlyMap<IssueNumber, TicketPriority> {
  const passesTo = new Map<IssueNumber, IssueNumber[]>();
  const read = new Set(open.issues.map((issue) => issue.ticket.number));
  const edge = (from: IssueNumber, to: IssueNumber) => {
    if (read.has(from) && read.has(to)) {
      const tos = passesTo.get(from) ?? [];
      tos.push(to);
      passesTo.set(from, tos);
    }
  };
  for (const issue of open.issues) {
    if (issue.parent !== undefined) {
      edge(issue.parent, issue.ticket.number);
    }
    for (const blocker of issue.openBlockerNumbers) {
      edge(issue.ticket.number, blocker);
    }
  }

  const labelled = open.issues
    .flatMap(({ ticket: { number, priority } }) =>
      priority === undefined ? [] : [{ number, priority }],
    )
    .sort((a, b) => a.priority - b.priority);
  const priorities = new Map<IssueNumber, TicketPriority>();
  for (const { number, priority } of labelled) {
    if (priorities.has(number)) {
      continue;
    }
    const reached = [number];
    priorities.set(number, priority);
    for (let next = reached.pop(); next !== undefined; next = reached.pop()) {
      for (const to of passesTo.get(next) ?? []) {
        if (!priorities.has(to)) {
          priorities.set(to, priority);
          reached.push(to);
        }
      }
    }
  }
  return priorities;
}

/**
 * Whether an open issue in `open` is a rebase ticket bound to `pullRequest`,
 * whatever that issue's own labels — a rebase ticket handed back to the
 * developer still counts, per `CONTEXT.md`'s "Conflict sweep".
 *
 * Only as complete as `open` itself: a truncated backlog (`open.truncated`)
 * can leave an existing rebase ticket out of `issues`, in which case this
 * reads `false` for a pull request that does have one open.
 */
export function openRebaseTicketFor(
  open: OpenIssues,
  pullRequest: PullRequestUrl,
): boolean {
  return open.issues.some(
    ({ ticket }) => isRebaseTicket(ticket) && ticket.pullRequest.url === pullRequest,
  );
}

/** A ticket narrowed to the review kind, once `isReviewTicket` has said so. */
export type ReviewTicket = Ticket & {
  pullRequest: PullRequestBinding & { kind: "review" };
};

/** A ticket narrowed to the apply-review kind, once `isApplyReviewTicket` has said so. */
export type ApplyReviewTicket = Ticket & {
  pullRequest: PullRequestBinding & { kind: "apply-review" };
};

/** A ticket narrowed to the rebase kind, once `isRebaseTicket` has said so. */
export type RebaseTicket = Ticket & {
  pullRequest: PullRequestBinding & { kind: "rebase" };
};

/** A ticket narrowed to any pull-request-bound kind, once `isPullRequestTicket` has said so. */
export type PullRequestTicket = Ticket & { pullRequest: PullRequestBinding };

/** A ticket narrowed to the spec review kind, once `isSpecReviewTicket` has said so. */
export type SpecReviewTicket = Ticket & {
  pullRequest?: undefined;
  specReview: true;
};

/** A ticket narrowed to the ux review kind, once `isUxReviewTicket` has said so. */
export type UxReviewTicket = Ticket & {
  pullRequest?: undefined;
  specReview?: undefined;
  uxReview: true;
};

/** A ticket narrowed to the design review kind, once `isDesignReviewTicket` has said so. */
export type DesignReviewTicket = Ticket & {
  pullRequest?: undefined;
  specReview?: undefined;
  uxReview?: undefined;
  designReview: true;
};

/** Whether `ticket` is a review ticket. */
export function isReviewTicket(ticket: Ticket): ticket is ReviewTicket {
  return ticket.pullRequest?.kind === "review";
}

/** Whether `ticket` is an apply-review ticket. */
export function isApplyReviewTicket(
  ticket: Ticket,
): ticket is ApplyReviewTicket {
  return ticket.pullRequest?.kind === "apply-review";
}

/** Whether `ticket` is a rebase ticket. */
export function isRebaseTicket(ticket: Ticket): ticket is RebaseTicket {
  return ticket.pullRequest?.kind === "rebase";
}

/** Whether `ticket` is bound to a pull request at all. */
export function isPullRequestTicket(
  ticket: Ticket,
): ticket is PullRequestTicket {
  return ticket.pullRequest !== undefined;
}

/**
 * Whether `ticket` is a spec review ticket: bound to no pull request, and
 * carrying the spec review label. Per `CONTEXT.md`'s "Spec review ticket",
 * the first ticket kind that is not bound to a pull request.
 */
export function isSpecReviewTicket(
  ticket: Ticket,
): ticket is SpecReviewTicket {
  return ticket.pullRequest === undefined && ticket.specReview === true;
}

/**
 * Whether `ticket` is a ux review ticket: bound to no pull request, carrying
 * the ux-review label and not the spec review one, which wins where a ticket
 * carries both.
 */
export function isUxReviewTicket(ticket: Ticket): ticket is UxReviewTicket {
  return (
    ticket.pullRequest === undefined &&
    ticket.specReview !== true &&
    ticket.uxReview === true
  );
}

/**
 * Whether `ticket` is a design review ticket: bound to no pull request,
 * carrying the design-review label and neither the spec review label nor the
 * ux-review one, which win in that order where a ticket carries several.
 */
export function isDesignReviewTicket(
  ticket: Ticket,
): ticket is DesignReviewTicket {
  return (
    ticket.pullRequest === undefined &&
    ticket.specReview !== true &&
    ticket.uxReview !== true &&
    ticket.designReview === true
  );
}

/**
 * The size `ticket` itself declares, or `undefined` where it names none: an
 * unsized ticket, or any pull request ticket, which never inherits its
 * parent's size, per `CONTEXT.md`'s "Size label". Resolved once here so the
 * run estimate and the developer-facing size flag apply their own fallback
 * to the same fact rather than to two copies of it.
 */
export function declaredSize(ticket: Ticket): Size | undefined {
  return !isPullRequestTicket(ticket) && ticket.sizeLabel?.kind === "declared"
    ? ticket.sizeLabel.size
    : undefined;
}

/** The kinds of ticket the loop runs, each of which may have its own model. */
export const TICKET_KINDS = [
  "implementation",
  "review",
  "apply-review",
  "rebase",
  "spec-review",
  "ux-review",
  "design-review",
] as const;

export type TicketKind = (typeof TICKET_KINDS)[number];

/** Whether `value` is one of the seven ticket kinds. */
export function isTicketKind(value: string): value is TicketKind {
  return (TICKET_KINDS as readonly string[]).includes(value);
}

/**
 * Which kind `ticket` is, decided in order: its pull request binding's kind,
 * else a spec review where it carries the spec review label, else a ux review
 * where it carries the ux-review label, else a design review where it carries
 * the design-review label, else an implementation.
 */
export function ticketKind<T extends Ticket>(
  ticket: T,
): T extends ReviewTicket
  ? "review"
  : T extends ApplyReviewTicket
    ? "apply-review"
    : T extends RebaseTicket
      ? "rebase"
      : T extends SpecReviewTicket
        ? "spec-review"
        : T extends UxReviewTicket
          ? "ux-review"
          : T extends DesignReviewTicket
            ? "design-review"
            : TicketKind;
export function ticketKind(ticket: Ticket): TicketKind {
  if (ticket.pullRequest !== undefined) {
    return ticket.pullRequest.kind;
  }
  if (ticket.specReview === true) {
    return "spec-review";
  }
  if (ticket.uxReview === true) {
    return "ux-review";
  }
  return ticket.designReview === true ? "design-review" : "implementation";
}

/**
 * What `ticket`'s discoveries land on, named for a developer-facing comment:
 * a spec review ticket's is its supertask, a ux review ticket's is the ticket
 * itself, every other kind's is its implementation ticket. The one place this
 * choice is made, so `discoveryTargetFor` and a discovery-blocked hand-back's
 * comment can never disagree on the noun.
 */
export function targetNoun(
  ticket: Ticket,
): "supertask" | "ux review ticket" | "design review ticket" | "implementation ticket" {
  switch (ticketKind(ticket)) {
    case "spec-review":
      return "supertask";
    case "ux-review":
      return "ux review ticket";
    case "design-review":
      return "design review ticket";
    default:
      return "implementation ticket";
  }
}

/**
 * Reads and writes the tickets the loop works from.
 *
 * Only the read path, the hand-back and the review are declared. The rest of
 * the write path — the summary — is declared by the code that needs it.
 */
export interface IssueTracker {
  /**
   * The project's open issues, whatever their labels, newest first and no
   * more than one morning reads. Eligible or not, since ticket priority can
   * reach a ticket through issues that are not themselves eligible; the
   * tracker reports facts, and selection is what judges them. A project with
   * no open issues returns an empty list; that is a normal morning, not an
   * error.
   */
  listOpenIssues(repo: RepoSlug): Promise<OpenIssues>;
  /**
   * The issues of `repo` that closed at or after `since`, newest first and
   * no more than the adapter's own limit, and whether more than that closed.
   * What the board reads its Done column from; nothing the loop selects
   * from. None is a normal answer.
   */
  listRecentlyClosedIssues(repo: RepoSlug, since: Date): Promise<RecentlyClosedIssues>;
  /**
   * The announcements on the issues of `repo` that closed as completed at or
   * after `since`, newest first and no more than the adapter's own limit, and
   * whether more than that closed. An issue closed as not planned, or with no
   * announcement comment (see `announcementIn`), is left out; where it has
   * several, the latest counts. What the board's Landed tab reads; none is a
   * normal answer.
   */
  listLandedAnnouncements(repo: RepoSlug, since: Date): Promise<LandedAnnouncements>;
  /**
   * The issues of `repo` that closed as completed at or after `since`, oldest
   * first and no more than the adapter's own limit, whatever their kind — one
   * closed as not planned is never among them, nor spends the limit. What the
   * announcement sweep (`announcement-sweep.ts`) judges from.
   */
  listClosedForAnnouncement(repo: RepoSlug, since: Date): Promise<ClosedForAnnouncement>;
  /**
   * The open issues of `repo` carrying `needs-triage`, newest first and no
   * more than the adapter's own limit. What the triage sweep
   * (`triage-sweep.ts`) judges from; none is a normal answer.
   */
  listNeedsTriage(repo: RepoSlug): Promise<TriageCandidate[]>;
  /**
   * Moves `ticket` out of `needs-triage` into `destination`: takes the one
   * label off and puts the other on, and touches nothing else — never a
   * grant, which only a developer gives.
   */
  moveOutOfTriage(ticket: IssueReference, destination: TriageDestination): Promise<void>;
  /**
   * Every sub-issue of `ticket`, open or closed alike — see {@link SubIssue}.
   *
   * What the spec review sweep (`spec-review-sweep.ts`) reads a supertask
   * with before opening a spec review for it: the guard that fires at most
   * once per supertask, ever, and the sub-issues its body names. Unlike
   * {@link listOpenIssues}, which only ever sees a project's open issues, this
   * is the read that reaches a closed one for a supertask's sub-issues — per
   * `CONTEXT.md`'s "Spec review ticket", nothing else about them needs to.
   * {@link listUiReviewTickets} reaches a closed one of a UI review kind.
   */
  listSubIssues(ticket: Ticket): Promise<SubIssue[]>;
  /**
   * Every ticket in `repo` carrying `kind`'s label, open or closed alike, in
   * no particular order and no more than the adapter's own limit on them,
   * each with the instant it closed where it has.
   *
   * What the UI changes gatherer (`ui-changes.ts`) reads a project's last
   * review of a kind from: the closed one with the largest `closedAt`, and
   * whether one is open.
   */
  listUiReviewTickets(repo: RepoSlug, kind: UiReviewKind): Promise<UiReviewTicketRecord[]>;
  /**
   * The open issues in `ticket`'s repo whose body carries the line
   * `discoveredBody` writes for `ticket` — the discoveries already filed
   * against it, by whichever run — newest first. Closed ones are left out: a
   * closed discovery is settled, and listing it would only keep a run from
   * re-filing something that then needs doing again. None is a normal answer.
   */
  listOpenDiscoveredTickets(ticket: Ticket): Promise<DiscoveredTicketSummary[]>;
  /**
   * The last edit of `ticket`'s title or body when an account other than the
   * developer made it after `ready-for-agent` was last applied — see
   * {@link foreignEditSinceReady}; undefined otherwise. `openedBy` is the
   * account that opened `ticket`, as the listing reports it. Reads no edit
   * history for a ticket the developer opened in a repo where no account but
   * the developer can edit; one opened by anyone else is always read, since a
   * stranger can edit a ticket they opened without being a collaborator.
   */
  foreignEditSinceReady(
    ticket: IssueReference,
    openedBy?: Login | null,
  ): Promise<ContentEdit | undefined>;
  /**
   * Whether `ticket` had turboable consent at `instant`, read from its label
   * timeline rather than its current labels, and checked against `spans` —
   * see {@link turboableConsentAt}, which does the replaying and the span
   * check both. `spans` must include every run span recorded in any project —
   * the caller's full `State.runSpans` does, unfiltered, since a span for
   * another repo counts too — and an empty array reads as no
   * spans recorded, not as skipping the check.
   *
   * What the merge gate checks against the instant a ticket's implementation
   * run started: a label added only after that instant, added and then
   * removed again before it, or added by a run on a different ticket before
   * this one's own run started, must not count as consent given in time —
   * and only a read of history, rather than the present, can tell any of
   * those from a human's grant. `grants` is the state's grant records, which
   * let a grant inside a run span count — see {@link turboableConsentAt}.
   * Answers with a {@link GrantConsent} so
   * the caller's own "not turboable" reason can name which check said no.
   */
  wasTurboableAt(
    ticket: Ticket,
    instant: Date,
    spans: readonly RunSpan[],
    grants: readonly GrantRecord[],
  ): Promise<GrantConsent>;
  /**
   * Whether `ticket` had `label`'s consent at `instant`: `wasTurboableAt`
   * for any `GrantLabel`, by the same rule (see {@link grantConsentAt}).
   */
  wasGrantedAt(
    label: GrantLabel,
    ticket: Ticket,
    instant: Date,
    spans: readonly RunSpan[],
    grants: readonly GrantRecord[],
  ): Promise<GrantConsent>;
  /**
   * Opens, in `repo`, the ticket asking for its `ux` npm script, and answers
   * with it: titled {@link UX_SCRIPT_TICKET_TITLE}, bodied {@link
   * UX_SCRIPT_TICKET_BODY} and born carrying {@link uxScriptTicketLabels}.
   * Whether `repo` needs one is the caller's to judge — see `ux-script-sweep.ts`.
   */
  createUxScriptTicket(repo: RepoSlug): Promise<Ticket>;
  /**
   * Opens a spec review ticket against `ticket`, a supertask — a sub-issue
   * carrying `body` — and answers with it.
   *
   * Born carrying ready-for-agent, the spec review label and `size:L`, the
   * same way {@link createReviewTicket}'s review is born eligible: a spec
   * review nobody labelled is one that never runs on a morning nobody is
   * around. `body` is composed by the caller, not here — per `CONTEXT.md`'s
   * "Spec review sweep", it names the supertask and every sub-issue in
   * scope, with a fact (a pull request's branch and state) this port alone
   * cannot read, since that comes from the repo host rather than the
   * tracker.
   *
   * `ticket` is read, never written: the spec review is queued beside the
   * supertask it reviews, and closing or relabelling that one stays the
   * developer's.
   */
  createSpecReviewTicket(ticket: Ticket, body: string): Promise<Ticket>;
  /**
   * Links `specReview` — a spec review ticket for `supertask` that a prior
   * sweep already opened but could not link, found unlinked by its title and
   * its spec-review label rather than by any sub-issue relation — as
   * `supertask`'s sub-issue now, in place of opening a duplicate.
   *
   * `body` is `specReviewBody`'s own text, the same {@link
   * createSpecReviewTicket} would compose for a new one — but lazy, since it
   * is needed only where the tracker has no native sub-issue relation, in
   * which case it replaces `specReview`'s own body outright, the same
   * fallback {@link createSpecReviewTicket} takes. Where sub-issues are
   * native, as they ordinarily are, `body` is never called: the caller is
   * spared composing it, and the ticket the caller found floating keeps
   * whatever text it already carried.
   *
   * `supertask` is read, never written, same as {@link createSpecReviewTicket}.
   */
  linkSpecReviewTicket(
    specReview: Ticket,
    supertask: Ticket,
    body: () => Promise<string>,
  ): Promise<void>;
  /**
   * Opens a review ticket against `ticket` — a sub-issue asking for the draft
   * pull request at `pullRequest` to be reviewed — and answers with it.
   *
   * Born carrying ready-for-agent, the one place anything but the developer
   * applies that label. Safe here because the ticket it creates is bounded by
   * a pull request that already exists, and necessary because a review nobody
   * labelled is a review that never happens on a morning nobody is around.
   *
   * `ticket` is read, never written: the review is queued beside the ticket
   * that earned it, and closing or relabelling that one stays the developer's.
   */
  createReviewTicket(
    ticket: Ticket,
    pullRequest: PullRequestUrl,
  ): Promise<Ticket>;

  /**
   * Opens an apply-review ticket against `ticket` — a sub-issue asking for
   * every open review thread on the draft pull request at `pullRequest` to
   * be worked — and answers with it: the ticket the `/apply-review` workflow
   * opens when the developer comments, opened by the loop itself.
   *
   * Born carrying ready-for-agent, as {@link createReviewTicket}'s review is,
   * and for the same reason. Its body carries the line the workflow writes, so
   * a later morning binds it to `pullRequest` as it does the workflow's own.
   *
   * `ticket` is read, never written.
   */
  createApplyReviewTicket(
    ticket: Ticket,
    pullRequest: PullRequestUrl,
  ): Promise<Ticket>;

  /**
   * Opens an issue in `repo` asking an agent to bump a pinned package, and
   * answers with it. Born carrying ready-for-agent, turboable and enhancement
   * (see {@link BUMP_TICKET_LABELS}): the ticket is bounded by one named
   * release, and a bump nobody labelled never runs on a morning nobody is
   * around.
   */
  createBumpTicket(repo: RepoSlug, text: BumpTicketText): Promise<Ticket>;
  /**
   * Replaces `ticket`'s title and body, leaving its labels, comments and
   * state exactly as they are.
   */
  rewriteTicket(ticket: IssueReference, text: BumpTicketText): Promise<void>;
  /**
   * Closes the open bump `ticket` as completed, with `comment` saying why: its
   * project's pin already reaches, or passes, the package's latest release,
   * which may be later than the one the ticket asked for. Labels are left as
   * they are. A method of its own, not `closeRebaseTicket` or the like, since
   * those take their own ticket kinds.
   */
  closeBumpTicket(ticket: Ticket, comment: string): Promise<void>;

  /**
   * Gives `ticket` back to the developer once the loop has stopped working on
   * it — whether the run failed or finished: comments `comment` on it, and
   * moves it from ready-for-agent to ready-for-human.
   *
   * The comment and the relabel are one operation, because a ticket the loop
   * has stopped working on that nobody has been told about is the failure this
   * exists to prevent. Relabelling is also the whole of the no-retry rule: a
   * ticket without ready-for-agent is not eligible, so tomorrow's invocation
   * cannot select it and spend another morning on it — the same rule that
   * keeps a finished run's ticket from being reselected once its work is
   * waiting in a draft pull request, or once it committed nothing at all.
   *
   * Checked against the tracker before either write: a ticket already closed —
   * by an overlapping run that finished it first, most commonly — is left
   * exactly as it is, no comment and no label touched, and the answer says so.
   * Closing is itself the no-retry rule for the ticket kinds the loop closes;
   * relabelling a closed ticket ready-for-human would put it back in front of
   * the developer for work that is already done.
   */
  handBack(ticket: Ticket, comment: string): Promise<HandBackOutcome>;

  /**
   * Posts `comment` on `ticket` and touches no label — the plain half of
   * what `handBack` does alongside a relabel, for a note that is not itself
   * a hand-back: nothing about it is specific to a run ending.
   */
  comment(ticket: Ticket, comment: string): Promise<void>;

  /**
   * Adds `TURBOABLE_LABEL` to `ticket`, creating the label first where the
   * repo has never had it: `gh issue edit --add-label` refuses a label that
   * does not exist. The label half of the developer's own grant (ADR 0012).
   */
  labelTurboable(ticket: IssueReference): Promise<void>;

  /**
   * Adds `label` to `ticket` as `labelTurboable` does `TURBOABLE_LABEL`:
   * the label half of the developer's grant of any `GrantLabel`.
   */
  labelGranted(ticket: IssueReference, label: GrantLabel): Promise<void>;

  /**
   * Opens an issue in the same repo as `ticket` — a ticket discovered while
   * working `ticket`, not a sub-issue of it. Its body is `discovery.body`
   * followed by a line naming `ticket`, per `discoveredBody`.
   *
   * `discovery.ready` decides which state and size it is born carrying, per
   * `CONTEXT.md`'s "Ready discovery": absent or false, it is labelled
   * needs-triage and enhancement, never ready-for-agent — the maintainer
   * triages it like any other report. `true` labels it
   * ready-for-agent, size:S and enhancement instead, skipping needs-triage
   * outright, and also marks it with the ready discovery label — never
   * removed — so a later run working it is told, through `Ticket.readyDiscovery`,
   * that it was itself born this way, for the chain guard.
   *
   * `discovery.blocking` also adds a native `blocked_by` edge, so `ticket`
   * is blocked by the new issue until it closes — for a discovery serious
   * enough that `ticket`'s own work should wait on it. Left unset or false,
   * no edge is added. Independent of `ready`: a ready prerequisite still
   * blocks its ticket, same as any other prerequisite.
   *
   * Answers with the new ticket either way. Where the edge is asked for and
   * refused, the created issue is not lost: the rejection names it, since a
   * discovery that exists but nobody was told to look for is worse than one
   * this simply failed to open.
   */
  createDiscoveredTicket(
    ticket: Ticket,
    discovery: DiscoveredTicketRequest,
  ): Promise<Ticket>;

  /**
   * Opens one finding of the UX or design review `review` as a ticket of its
   * own in `repo` — the review's own repo, `household-ui`'s for a finding the
   * report tagged for the kit, or `household` itself for such a finding of a
   * `household` review — and answers with it. Born carrying
   * `findingTicketLabels(finding)`: needs-triage and enhancement, plus
   * `finding.label` when set. The developer triages it like any other report.
   * Its body is `finding.body` followed by a line naming `review`, per
   * `findingBody`.
   */
  createFindingTicket(
    repo: RepoSlug,
    review: Ticket,
    finding: FindingTicketRequest,
  ): Promise<Ticket>;

  /**
   * Closes the UX or design review `ticket` as completed with `comment`,
   * listing the tickets its findings were filed as, and takes ready-for-agent
   * off it. As `closeReviewTicket`, the close is what makes the ticket
   * un-selectable and the label removal is best effort.
   */
  closeFiledReviewTicket(ticket: Ticket, comment: string): Promise<void>;

  /**
   * Adds a native `blocked_by` edge from `ticket` to `prerequisite` when
   * `prerequisite` is open right now, and answers whether it did.
   *
   * What `fileDiscovery` (`discovery-routing.ts`) tries before falling back
   * to `createDiscoveredTicket`, per `CONTEXT.md`'s "Discovery": a
   * prerequisite naming an issue that is already ticketed and still open
   * blocks `ticket` on that issue directly, rather than opening a new one
   * nobody will ever close. `false` where `prerequisite` is closed or does
   * not exist: nothing on the tracker changes, and the caller falls back to
   * `createDiscoveredTicket`.
   *
   * `prerequisite` names only a repo and a number, never a full `Ticket`:
   * nothing else about it is read, and it may be `ticket`'s own repo or
   * another project's — a prerequisite discovery may name either.
   */
  blockOnIfOpen(ticket: Ticket, prerequisite: IssueReference): Promise<boolean>;

  /**
   * Whether a comment on `ticket` opens with `Decision (developer,`, was
   * posted at or after `since`, and was authored by the developer — the
   * account that owns `ticket`'s repo, never anyone the comment's text names.
   * A decision-shaped comment from any other account does not count: the
   * developer has answered since then only by their own hand. A read
   * that fails throws, since it says nothing about the ticket.
   */
  hasDeveloperDecisionSince(ticket: IssueReference, since: Date): Promise<boolean>;

  /**
   * The accounts behind the decision-shaped comments on `ticket` — opening
   * with `Decision (developer,`, posted at or after `since` — that
   * `hasDeveloperDecisionSince` ignores because the developer did not write
   * them: one entry per comment, oldest first, `GHOST_LOGIN` for an account GitHub no
   * longer has. Never the comments' text.
   */
  ignoredDecisionAuthorsSince(ticket: IssueReference, since: Date): Promise<Login[]>;

  /**
   * Puts a handed-back `ticket` back in the queue: takes `ready-for-human`
   * off it and puts `ready-for-agent` on, and touches nothing else — never a
   * grant, which only a developer gives.
   */
  returnHandedBack(ticket: IssueReference): Promise<void>;

  /**
   * Whether `ticket` is open and carries `ready-for-human`: still waiting on
   * the developer. `false` for a closed ticket and for one that does not
   * exist, as `blockOnIfOpen`'s own read of a prerequisite is; a read that
   * fails any other way throws, since it says nothing about the ticket.
   */
  isWaitingOnDeveloper(ticket: IssueReference): Promise<boolean>;

  /**
   * Whether a comment on `ticket` opens with `ANNOUNCEMENT_MARKER`: it already
   * carries an announcement. A read that fails throws, since it says nothing
   * about the ticket.
   */
  hasAnnouncementComment(ticket: IssueReference): Promise<boolean>;

  /**
   * Closes `ticket`, once its review has been posted, and takes
   * ready-for-agent off it. One of the two tickets the loop ever closes
   * itself, both pull request tickets: a review that finished needs nobody
   * to close it by hand, and the ticket it reviews stays the developer's
   * either way.
   *
   * The label matters even though a closed ticket is already ineligible:
   * without it, reopening the ticket would silently put it back in the
   * queue, and a label query would find a closed review still marked ready
   * for an agent. Best effort on the label alone — the close is what makes
   * the ticket un-selectable, so a caller told this failed still finds it
   * closed and just missing the label.
   *
   * `comment` is absent for a review that posted its findings straight to the
   * pull request, which needs nothing further said on the ticket itself; a
   * review closed for a pull request already merged or closed carries one
   * naming why.
   */
  closeReviewTicket(ticket: ReviewTicket, comment?: string): Promise<void>;

  /**
   * Closes `ticket` with `comment`, once every thread on its pull request is
   * answered — or none was open to answer — and the pull request is marked
   * ready for review, or once the pull request itself was already merged or
   * closed, in which case nothing is marked. The comment says which, since an
   * apply-review ticket that closed with nothing applied reads, without one,
   * like work lost.
   */
  closeApplyReviewTicket(
    ticket: ApplyReviewTicket,
    comment: string,
  ): Promise<void>;

  /**
   * Closes `ticket` with `comment`, once its pull request no longer needs a
   * rebase — or needed none when the run started — or once the pull request
   * itself was already merged or closed, in which case mergeability is never
   * asked. Its own call rather than `closeApplyReviewTicket` reused: what the
   * comment says differs, a rebase promotes nothing, and a rebase ticket is
   * never the one an apply-review close's promotion is about.
   */
  closeRebaseTicket(ticket: RebaseTicket, comment: string): Promise<void>;
}

/**
 * The title a review ticket carries. Says what it is and which ticket earned
 * it, because a backlog is read as a list of titles and selection has to be
 * able to tell a review from an implementation.
 *
 * Beside the verb that opens one rather than in the adapter, so that every
 * implementation of the port — and the fake the loop is tested against —
 * names a review the same way.
 */
export function reviewTitle(ticket: Ticket): string {
  return `Review the draft pull request for #${ticket.number}`;
}

/**
 * The title an apply-review ticket carries, as the `/apply-review` workflow
 * writes it: the pull request's number, read off its URL.
 */
export function applyReviewTitle(pullRequest: PullRequestUrl): string {
  return `Apply the review on #${pullRequestNumber(pullRequest)}`;
}

/**
 * The line an apply-review ticket's body carries, as the `/apply-review`
 * workflow writes it: the one thing binding the ticket to its pull request.
 */
export function applyReviewBody(ticket: Ticket, pullRequest: PullRequestUrl): string {
  return `Apply the review on ${pullRequest}, the draft pull request opened for #${ticket.number}.`;
}

/**
 * The size label a spec review ticket is born carrying, per `CONTEXT.md`'s
 * "Spec review ticket": `size:L` suits the scope of a whole-repo review. The
 * one place the literal lives; `createSpecReviewTicket`'s every
 * implementation applies it.
 */
export const SPEC_REVIEW_SIZE_LABEL = `${SIZE_LABEL_PREFIX}L`;

/**
 * The size label a ready discovery's ticket is born carrying, per
 * `CONTEXT.md`'s "Ready discovery": `size:S`, since a discovery declares
 * itself ready only when its work is that small. The one place the literal
 * lives.
 */
export const SIZE_S_LABEL = `${SIZE_LABEL_PREFIX}S`;

/**
 * The labels `IssueTracker.createDiscoveredTicket` opens a ticket with, per
 * `ready`: needs-triage and enhancement where it is not, ready-for-agent,
 * size:S, enhancement and the ready discovery label where it is. Beside the
 * port so the real tracker and the fake open a ticket carrying the very same
 * set, in the very same order, rather than each restating it by hand where
 * the two could drift apart unnoticed.
 */
export function discoveredTicketLabels(
  ready: boolean,
): readonly [string, string, ...string[]] {
  return ready
    ? [READY_FOR_AGENT_LABEL, SIZE_S_LABEL, ENHANCEMENT_LABEL, READY_DISCOVERY_LABEL]
    : [NEEDS_TRIAGE_LABEL, ENHANCEMENT_LABEL];
}

/** One finding of a review, as it is opened: its title and body, and the label it carries beyond the usual ones. */
export interface FindingTicketRequest {
  title: string;
  body: string;
  label?: string;
}

/**
 * The labels a finding's ticket is born carrying: `discoveredTicketLabels(false)`,
 * then the finding's own label when it has one. Beside the port so the real
 * tracker and the fake open it with the very same set.
 */
export function findingTicketLabels(
  finding: FindingTicketRequest,
): readonly [string, string, ...string[]] {
  const [first, second, ...rest] = discoveredTicketLabels(false);
  return [first, second, ...rest, ...(finding.label === undefined ? [] : [finding.label])];
}

/**
 * The body a finding ticket carries: `body`, followed by a line naming the
 * review ticket it came from. Beside the verb that opens one so the real
 * tracker and the fake write the same body.
 */
export function findingBody(review: Ticket, body: string): string {
  return `${body}\n\nFound by review ${ticketReference(review)}.`;
}

/**
 * The labels `IssueTracker.createBumpTicket` opens a ticket with. Beside the
 * port so the real tracker and the fake open a ticket carrying the very same
 * set.
 */
export const BUMP_TICKET_LABELS = [
  READY_FOR_AGENT_LABEL,
  TURBOABLE_LABEL,
  ENHANCEMENT_LABEL,
] as const;

/** The title a bump ticket for `pkg` carries while it asks for `tag`. */
export function bumpTicketTitle(pkg: string, tag: ReleaseTag): string {
  return `${bumpTicketTitlePrefix(pkg)}${tag}`;
}

function bumpTicketTitlePrefix(pkg: string): string {
  return `Bump ${pkg} to `;
}

/**
 * Whether `ticket` is a bump ticket for `pkg`, whatever release it asks for
 * now: what tells an open one from every other ticket in the backlog.
 */
export function isBumpTicketFor(ticket: Pick<Ticket, "title">, pkg: string): boolean {
  const prefix = bumpTicketTitlePrefix(pkg);
  return ticket.title.startsWith(prefix) && isReleaseTag(ticket.title.slice(prefix.length));
}

/** The comment the sweep closes a bump ticket with once `pinned` reaches `latest`, naming both releases. */
export function bumpClosedComment(pkg: string, pinned: ReleaseTag, latest: ReleaseTag): string {
  return `The pin of \`${pkg}\` is already \`${pinned}\`, which reaches the latest release, \`${latest}\`. Closing as completed.`;
}

/** The title and body a bump ticket carries together. */
export interface BumpTicketText {
  title: string;
  body: string;
}

/** What a bump ticket for `pkg`, pinned at `pinned`, is titled and asks of the agent that works it, for the `tag` release. */
export function bumpTicketText(pkg: string, tag: ReleaseTag, pinned: ReleaseTag): BumpTicketText {
  const body = [
    `This project pins ${pkg} at ${pinned}; its latest release is ${tag}.`,
    "",
    `Bump the pin to \`${tag}\`, refresh the lockfile, and fix whatever the bump breaks.`,
  ].join("\n");
  return { title: bumpTicketTitle(pkg, tag), body };
}

/**
 * The title of the ticket asking a UI project for its `ux` npm script. Fixed,
 * not numbered: the ux-script sweep finds an open one by this title alone, so
 * the tracker that files it and the sweep that looks for it agree on it here.
 */
export const UX_SCRIPT_TICKET_TITLE =
  "Add a `ux` npm script that starts the app seeded with a named scenario";

/** The size label the ux-script ticket is born carrying; see {@link uxScriptTicketLabels}. */
export const SIZE_M_LABEL = `${SIZE_LABEL_PREFIX}M`;

/**
 * The labels `IssueTracker.createUxScriptTicket` opens a ticket with: eligible
 * and turboable from birth, size:M. Beside the port so the real tracker and
 * the fake agree.
 */
export const uxScriptTicketLabels = [
  READY_FOR_AGENT_LABEL,
  SIZE_M_LABEL,
  ENHANCEMENT_LABEL,
  TURBOABLE_LABEL,
] as const;

/** The brief an agent needs to write the `ux` script a UX review launches the app with. */
export const UX_SCRIPT_TICKET_BODY = `## Current behavior
A UX review (the ux-review skill) launches the app with \`npm run ux -- --scenario <name>\` (default scenario \`owner-with-items\`); this project's default branch has no \`ux\` script in \`package.json\`, so a review stops at once.

## Acceptance criteria
- \`npm run ux -- --scenario <name>\` starts the app against local emulators (no production data), seeded for the named scenario, and prints the URL it is served on.
- If sign-in goes through an Auth emulator, the output names the account to pick for the scenario.
- A scenario \`owner-with-items\` exists: a signed-in-able owner whose data fills every screen the project's UI shows, with enough variety that a review can walk each of them.

---
Filed by the loop: this project is registered \`ui: true\` and has no \`ux\` script.
`;

/**
 * The title a spec review ticket carries. Names the supertask it reviews, the
 * way `reviewTitle` names the ticket its review is for, so a backlog is read
 * as a list of titles that already tells a spec review apart from anything
 * else in it.
 */
export function specReviewTitle(ticket: Ticket): string {
  return `Spec review for #${ticket.number}`;
}
