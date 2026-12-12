import { errorMessage } from "./error-message.ts";
import type { RegisteredProject, RepoSlug } from "./ports/index.ts";
import { DESIGN_REVIEW_LABEL, UX_REVIEW_LABEL } from "./ports/index.ts";
import {
  gatherUiChanges,
  type UiChanges,
  type UiChangesPorts,
  type OpenReview,
  type RecentReview,
} from "./ui-changes.ts";
import { gatherProject, type ProjectWaiting, type WaitingListPorts } from "./waiting-list.ts";

/** The verbs a standup calls: what both gatherers need. */
export type StandupPorts = WaitingListPorts & UiChangesPorts;

/** One kind's UI changes as gathered. */
type StandupKind = UiChanges | OpenReview | RecentReview;

/** The design-review kind's changes are the named kind's: same `base`, `files`, `pin` and `tooBig`. */
export type SameAs = { outcome: "same-as"; kind: typeof UX_REVIEW_LABEL };

/** One project's part of the standup: what it waits on, or why that could not be read. */
export type StandupProject =
  | {
      repo: RepoSlug;
      waiting: ProjectWaiting;
      /** Per review kind; present only for a project that declares `ui: true`. */
      uiChanges?: { [UX_REVIEW_LABEL]: StandupKind; [DESIGN_REVIEW_LABEL]: StandupKind | SameAs };
    }
  | { repo: RepoSlug; error: string };

/**
 * Gathers the waiting list, and for a UI project the UI changes per review
 * kind (the design-review entry a `same-as` pointer where it shares the UX
 * kind's base), over every unpaused registered project. A project whose read fails is
 * reported with its error rather than failing the rest. Pure data, as JSON-safe
 * as the gatherers return it.
 */
export async function gatherStandup(
  ports: StandupPorts,
  projects: readonly RegisteredProject[],
  now: Date,
): Promise<StandupProject[]> {
  return Promise.all(
    projects
      .filter(({ paused }) => !paused)
      .map(async (project): Promise<StandupProject> => {
        try {
          const waiting = await gatherProject(ports, project.repo);
          if (project.ui !== true) {
            return { repo: project.repo, waiting };
          }
          const [ux, design] = await Promise.all([
            gatherUiChanges(ports, project.repo, UX_REVIEW_LABEL, now),
            gatherUiChanges(ports, project.repo, DESIGN_REVIEW_LABEL, now),
          ]);
          const sharesBase = ux.outcome === "changes" && design.outcome === "changes" && ux.base === design.base;
          const sameAs: SameAs = { outcome: "same-as", kind: UX_REVIEW_LABEL };
          const uiChanges = {
            [UX_REVIEW_LABEL]: ux,
            [DESIGN_REVIEW_LABEL]: sharesBase ? sameAs : design,
          };
          return { repo: project.repo, waiting, uiChanges };
        } catch (error) {
          return { repo: project.repo, error: errorMessage(error) };
        }
      }),
  );
}

/** The standup as printed: one line of JSON, no indentation. */
export function renderStandup(standup: readonly StandupProject[]): string {
  return JSON.stringify(standup);
}
