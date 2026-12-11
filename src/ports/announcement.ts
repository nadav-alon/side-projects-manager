declare const announcementBrand: unique symbol;

/**
 * The marker line an announcement comment opens with, and the pull request
 * body's verdict sits under. Defined once: every reader of an announcement —
 * the spec review, the announcement sweep, the board's Landed tab — finds it
 * by this line.
 */
export const ANNOUNCEMENT_MARKER = "📣 Announcement";

/**
 * What a landed change is worth to the project's user, in one or two lines:
 * see the glossary entry "Announcement" in `CONTEXT.md`.
 *
 * Branded, so a raw agent-output string cannot stand in for the one that was
 * checked, nor be swapped with the `TicketGist` or `Nits` it travels beside.
 * Values enter through `announcement` or `isAnnouncement`.
 */
export type Announcement = string & { readonly [announcementBrand]: true };

/** Whether `value` is one or two non-empty lines, trimmed of surrounding whitespace. */
export function isAnnouncement(value: string): value is Announcement {
  return (
    value !== "" &&
    value.trim() === value &&
    value.split("\n").length <= 2 &&
    value.split("\n").every((line) => line.trim() !== "")
  );
}

/** Narrows `value` to an `Announcement`, throwing if it is not one or two trimmed lines. */
export function announcement(value: string): Announcement {
  if (!isAnnouncement(value)) {
    throw new TypeError(
      `Not an announcement, expected one or two non-empty trimmed lines: ${JSON.stringify(value)}`,
    );
  }
  return value;
}
