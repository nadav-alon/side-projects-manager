import type { Announcement } from "./announcement.ts";
import type { Ticket } from "./issue-tracker.ts";

/** What the announcement sweep's judge reads of one closed ticket. */
export interface AnnouncementSubject {
  ticket: Ticket;
  /** The ticket's own body. */
  body: string;
  /** The body of the pull request that closed it; absent where none is known. */
  pullRequestBody?: string;
}

/**
 * Judges a closed ticket the announcement sweep (`announcement-sweep.ts`)
 * found no announcement for: writes one, or answers `undefined` when a user
 * of the project would not notice the change. A supertask always gets one;
 * for it the judge never answers `undefined`, and throws if it cannot write
 * one.
 *
 * A port because the judge is a cheap model, called outside any sandbox run.
 */
export interface AnnouncementJudge {
  judge(subject: AnnouncementSubject): Promise<Announcement | undefined>;
}
