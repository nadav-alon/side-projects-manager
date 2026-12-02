import type { TicketKind } from "./issue-tracker.ts";
import type { EffortLevel } from "./effort-level.ts";
import type { ModelName } from "./model-name.ts";

/**
 * What a kind of ticket runs on by default: its model, and the effort level to
 * run it at when the document names one. No effort leaves the level to the
 * CLI's own default for the model.
 */
export interface ModelDefault {
  readonly model: ModelName;
  readonly effort?: EffortLevel;
}

/**
 * The model, and optionally the effort, each kind of ticket runs on when it carries no model label, the
 * same for every project.
 *
 * A kind with no entry has no default, and runs on the model the sandbox image
 * is pinned to. That is also what a machine with no model defaults document
 * looks like: every kind left out.
 *
 * The developer's to write and the loop's only to read, like the budget.
 */
export type ModelDefaults = Readonly<Partial<Record<TicketKind, ModelDefault>>>;
