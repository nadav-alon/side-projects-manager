import { errorMessage } from "./error-message.ts";
import type { AppName, RegisteredProject, RepoSlug } from "./ports/index.ts";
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

/** Both review kinds' changes for one series: a repo's, or one app's. */
export interface StandupUiChanges {
  [UX_REVIEW_LABEL]: StandupKind;
  [DESIGN_REVIEW_LABEL]: StandupKind | SameAs;
}

/** One project's part of the standup: what it waits on, or why that could not be read. */
export type StandupProject =
  | {
      repo: RepoSlug;
      waiting: ProjectWaiting;
      /** Per review kind; present only for a single-app project that declares `ui: true`. */
      uiChanges?: StandupUiChanges;
      /**
       * Per app, then per review kind: present instead of `uiChanges` for a
       * project that declares `ui: true` and lists `apps`. Each app is its
       * own series.
       */
      uiChangesByApp?: Record<string, StandupUiChanges>;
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
          if (project.apps !== undefined) {
            const series = await Promise.all(
              project.apps.map(async (app) => [app, await gatherSeries(ports, project.repo, now, app)] as const),
            );
            return { repo: project.repo, waiting, uiChangesByApp: Object.fromEntries(series) };
          }
          return { repo: project.repo, waiting, uiChanges: await gatherSeries(ports, project.repo, now) };
        } catch (error) {
          return { repo: project.repo, error: errorMessage(error) };
        }
      }),
  );
}

/** Both kinds' UI changes for one series, the design kind a `same-as` where it shares the UX kind's base. */
async function gatherSeries(
  ports: StandupPorts,
  repo: RepoSlug,
  now: Date,
  app?: AppName,
): Promise<StandupUiChanges> {
  const [ux, design] = await Promise.all([
    gatherUiChanges(ports, repo, UX_REVIEW_LABEL, now, app),
    gatherUiChanges(ports, repo, DESIGN_REVIEW_LABEL, now, app),
  ]);
  const sharesBase = ux.outcome === "changes" && design.outcome === "changes" && ux.base === design.base;
  const sameAs: SameAs = { outcome: "same-as", kind: UX_REVIEW_LABEL };
  return { [UX_REVIEW_LABEL]: ux, [DESIGN_REVIEW_LABEL]: sharesBase ? sameAs : design };
}

/** The standup as printed: one line of JSON, no indentation. */
export function renderStandup(standup: readonly StandupProject[]): string {
  return JSON.stringify(standup);
}
