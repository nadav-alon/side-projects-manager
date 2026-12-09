import type { BoardIssue } from "./board.ts";

export const COLUMNS: readonly { id: ColumnId; title: string }[];

export type ColumnId = "triage" | "ready-agent" | "ready-human" | "in-pr" | "done";

export function columnOf(issue: BoardIssue): ColumnId | undefined;
