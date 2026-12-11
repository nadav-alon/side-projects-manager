declare const announcementBrand: unique symbol;

/**
 * The marker line an announcement comment opens with, and the pull request
 * body's verdict sits under. Defined once; readers find an announcement by
 * this line.
 */
export const ANNOUNCEMENT_MARKER = "📣 Announcement";

/** The comment that posts `announcement` on its ticket: the marker line, then the text. */
export function announcementComment(announcement: Announcement): string {
  return [ANNOUNCEMENT_MARKER, announcement].join("\n");
}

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

/**
 * The announcement a comment carries, or `undefined` where it is not one: a
 * comment is an announcement when its first line is the marker, and its text
 * is what follows, trimmed. A marker with no text after it is not one.
 */
export function announcementIn(comment: string): string | undefined {
  const [first, ...rest] = comment.replace(/\r\n/g, "\n").split("\n");
  if (first?.trim() !== ANNOUNCEMENT_MARKER) return undefined;
  const text = rest.join("\n").trim();
  return text === "" ? undefined : text;
}
