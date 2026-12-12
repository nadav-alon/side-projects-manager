import type { UsageSnapshot, UsageWindow } from "./adapters/usage-snapshot.ts";
import type { IssueNumber } from "./ports/issue-number.ts";
import type { RepoSlug } from "./ports/repo-slug.ts";
import type { TicketKind } from "./ports/index.ts";
import type { BoardIssue, BoardParent, BoardPullRequest, BoardSnapshot } from "./board.ts";

export const COLUMNS: readonly { id: ColumnId; title: string }[];

export type ColumnId = "parked" | "triage" | "ready-agent" | "ready-human" | "in-pr" | "done";

export function visibleColumns(showParked: boolean): readonly { id: ColumnId; title: string }[];

export function loadShowParked(storage: Pick<Storage, "getItem">): boolean;

export function saveShowParked(storage: Pick<Storage, "setItem">, showParked: boolean): void;

export function parkedToggleLabel(cards: readonly BoardCard[]): string;

export function columnOf(issue: BoardIssue): ColumnId | undefined;

export interface BoardCard {
  repo: RepoSlug;
  number: IssueNumber;
  title: string;
  url: string;
  column: ColumnId;
  kind: TicketKind;
  priority: string | undefined;
  size: string | undefined;
  model: string | undefined;
  turboable: boolean;
  needsGrilling: boolean;
  noTriageLabel: boolean;
  blocked: boolean;
  blockers: string[];
  blockerKeys: string[];
  pullRequest?: BoardPullRequest;
  parent?: BoardParent;
  machineTickets: string[];
}

export function boardCards(snapshot: BoardSnapshot): BoardCard[];

export interface SupertaskEntry {
  repo: RepoSlug;
  number: IssueNumber;
  title: string;
  url: string;
  closed: number | undefined;
  total: number | undefined;
}

/** A CSS colour for a project, stable for its slug. */
export function projectColour(repo: RepoSlug): string;

export function supertasksOf(snapshot: BoardSnapshot, filter?: { repos?: ReadonlySet<RepoSlug> }): SupertaskEntry[];

export function supertaskProgress(entry: Pick<SupertaskEntry, "closed" | "total">): string;

export function filterCards(
  cards: BoardCard[],
  filter?: { repos?: ReadonlySet<RepoSlug>; supertask?: { repo: RepoSlug; number: IssueNumber } },
): BoardCard[];

export interface QueueTicket {
  title: string;
  url: string;
  repo: RepoSlug;
  number: IssueNumber;
  priority: string | undefined;
  size: string | undefined;
  model: string | undefined;
  turboable: boolean;
  blockers: string[];
  pullRequest?: BoardPullRequest;
  reason?: "supertask" | "blocked" | "needs-grilling" | "ready-for-human" | "needs-triage" | "needs-info" | "parked" | "no triage label" | "not selectable";
}

export interface QueueSection {
  repo: RepoSlug;
  verdict?: string;
  error?: string;
  tickets: QueueTicket[];
}

export function queueSections(snapshot: BoardSnapshot): QueueSection[];

export function truncationNotices(snapshot: BoardSnapshot): string[];

export function landedTail(snapshot: BoardSnapshot, repos?: ReadonlySet<RepoSlug>): string | undefined;

export function landedFailures(snapshot: BoardSnapshot, repos?: ReadonlySet<RepoSlug>): string[];

export function columnHeading(
  column: { id: ColumnId; title: string },
  count: number,
  snapshot: BoardSnapshot,
  repos?: ReadonlySet<RepoSlug>,
): string;

export function queueNotice(snapshot: BoardSnapshot): string | undefined;

export function readTime(iso: string, now?: Date): string;

export interface LandedEntry {
  repo: RepoSlug;
  number: IssueNumber;
  title: string;
  url: string;
  supertask: boolean;
  announcement: string;
}

export interface LandedDay {
  /** The local day the tickets closed, "2026-12-10". */
  day: string;
  entries: LandedEntry[];
}

export function landedDays(snapshot: BoardSnapshot, filter?: { repos?: ReadonlySet<RepoSlug> | undefined }): LandedDay[];

export const USAGE_STALE_MS: number;

export interface UsageMeter {
  window: UsageWindow;
  /** "5h 42% · resets 2h10m", "week 0% · reset", or "5h —" for a window never observed. */
  text: string;
  level: "ok" | "warn" | "critical";
  muted: boolean;
  dimmed: boolean;
  /** "as of 40m ago", present only when the observation is stale. */
  age?: string;
}

export function usageMeters(snapshot: UsageSnapshot | undefined, nowMs: number): UsageMeter[];
