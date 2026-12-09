import type { IssueNumber } from "./ports/issue-number.ts";
import type { RepoSlug } from "./ports/repo-slug.ts";
import type { BoardIssue, BoardParent, BoardPullRequest, BoardSnapshot } from "./board.ts";

export const COLUMNS: readonly { id: ColumnId; title: string }[];

export type ColumnId = "triage" | "ready-agent" | "ready-human" | "in-pr" | "done";

export function columnOf(issue: BoardIssue): ColumnId | undefined;

export interface BoardCard {
  repo: RepoSlug;
  number: IssueNumber;
  title: string;
  url: string;
  column: ColumnId;
  priority: string | undefined;
  size: string | undefined;
  model: string | undefined;
  turboable: boolean;
  blocked: boolean;
  blockers: string[];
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

export function supertasksOf(snapshot: BoardSnapshot): SupertaskEntry[];

export function filterCards(
  cards: BoardCard[],
  filter?: { repos?: ReadonlySet<string>; supertask?: { repo: RepoSlug; number: IssueNumber } },
): BoardCard[];
