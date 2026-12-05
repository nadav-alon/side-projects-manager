import { errorMessage } from "./error-message.ts";
import type { RegisteredProject, RepoSlug, UiReviewKind } from "./ports/index.ts";
import { DESIGN_REVIEW_LABEL, UX_REVIEW_LABEL } from "./ports/index.ts";
import { gatherUiChanges, type UiChanges, type UiChangesPorts, type OpenReview } from "./ui-changes.ts";
import { gatherProject, type ProjectWaiting, type WaitingListPorts } from "./waiting-list.ts";

/** The verbs a standup calls: what both gatherers need. */
export type StandupPorts = WaitingListPorts & UiChangesPorts;

const UI_REVIEW_KINDS: readonly UiReviewKind[] = [UX_REVIEW_LABEL, DESIGN_REVIEW_LABEL];

/** One project's part of the standup: what it waits on, or why that could not be read. */
export type StandupProject =
  | {
      repo: RepoSlug;
      waiting: ProjectWaiting;
      /** Per review kind; present only for a project that declares `ui: true`. */
      uiChanges?: Record<UiReviewKind, UiChanges | OpenReview>;
    }
  | { repo: RepoSlug; error: string };

/**
 * Gathers the waiting list, and for a UI project the UI changes per review
 * kind, over every unpaused registered project. A project whose read fails is
 * reported with its error rather than failing the rest. Pure data, as JSON-safe
 * as the gatherers return it.
 */
export async function gatherStandup(
  ports: StandupPorts,
  projects: readonly RegisteredProject[],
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
          const uiChanges = Object.fromEntries(
            await Promise.all(
              UI_REVIEW_KINDS.map(async (kind) => [kind, await gatherUiChanges(ports, project.repo, kind)]),
            ),
          ) as Record<UiReviewKind, UiChanges | OpenReview>;
          return { repo: project.repo, waiting, uiChanges };
        } catch (error) {
          return { repo: project.repo, error: errorMessage(error) };
        }
      }),
  );
}
