import { isRepoSlug } from "./repo-slug.ts";
import { ticketReference, type Ticket } from "./issue-tracker.ts";

declare const mergeTrailerBrand: unique symbol;

/**
 * The line a merge commit's body carries as a git trailer:
 * `Grant-Record: <owner>/<repo>#<n>`, naming the ticket whose grant record
 * vouched for the merge.
 *
 * Branded, so arbitrary text cannot stand in for one. Values enter through
 * `grantRecordTrailer`, `mergeTrailer` or `isMergeTrailer`, which are the only
 * places the shape is checked.
 */
export type MergeTrailer = string & { readonly [mergeTrailerBrand]: true };

const SHAPE = /^Grant-Record: ([^#\s]+)#[1-9][0-9]*$/;

/** Whether `value` is shaped like `Grant-Record: owner/repo#n`. */
export function isMergeTrailer(value: string): value is MergeTrailer {
  const slug = SHAPE.exec(value)?.[1];
  return slug !== undefined && isRepoSlug(slug);
}

/** Narrows `value` to a `MergeTrailer`, throwing if it is not shaped like one. */
export function mergeTrailer(value: string): MergeTrailer {
  if (!isMergeTrailer(value)) {
    throw new TypeError(`Not a merge trailer, expected Grant-Record: owner/repo#n: ${JSON.stringify(value)}`);
  }
  return value;
}

/** The trailer naming `implementation`, the ticket a grant record vouched for. */
export function grantRecordTrailer(implementation: Pick<Ticket, "repo" | "number">): MergeTrailer {
  return mergeTrailer(`Grant-Record: ${ticketReference(implementation)}`);
}
