import { errorMessage } from "./error-message.ts";
import { handBack } from "./hand-back.ts";
import type { HandBackEnding, HandBackPorts, HandBackRecord } from "./hand-back.ts";
import type { RepoSlug, Ticket } from "./ports/index.ts";
import { repoOwner, repoSlug, ticketReference } from "./ports/index.ts";
import { parseFindings } from "./review-findings.ts";
import type { ReviewFinding } from "./review-findings.ts";

/** What a UX or design review's end came to: the tickets its findings became, when it filed them. */
export interface FiledReview {
  /**
   * What became of the review ticket itself. Where `filed` is set it was
   * closed instead of handed back: `"handed-back"` then means the close went
   * through.
   */
  handedBack: HandBackRecord;
  /** The tickets the findings were filed as, in report order; absent when the ticket was handed back as it always was. */
  filed?: Ticket[];
}

/** The shared kit's repo name: a finding tagged for it is filed there, in the reviewed project's owner's account. */
const KIT_REPO = "household-ui";

/**
 * Ends a finished UX or design review: files each finding of its report as a
 * needs-triage ticket in the repo the fix belongs in, then closes the review
 * ticket with a comment linking them all — per CONTEXT.md's "UX review
 * ticket". A report with no findings it can read, or a tracker that fails part
 * way, hands the ticket back as `handBack` always did, after noting any
 * tickets already filed so none is lost.
 */
export async function fileReviewFindings(
  ports: HandBackPorts,
  ticket: Ticket,
  ending: Extract<HandBackEnding, { kind: "ux-review-finished" | "design-review-finished" }>,
): Promise<FiledReview> {
  const findings = parseFindings(ending.output);
  if (findings === undefined) {
    return { handedBack: await handBack(ports, ticket, ending) };
  }
  const filed: Ticket[] = [];
  try {
    for (const finding of findings) {
      filed.push(await ports.tracker.createFindingTicket(repoFor(ticket, finding), ticket, finding));
    }
    await ports.tracker.closeFiledReviewTicket(ticket, closingComment(ending.kind, filed));
    return { handedBack: { outcome: "handed-back" }, filed };
  } catch (error: unknown) {
    if (filed.length > 0) {
      await ports.tracker
        .comment(ticket, failureNote(filed, error))
        .catch(() => undefined);
    }
    return { handedBack: await handBack(ports, ticket, ending), ...(filed.length > 0 && { filed }) };
  }
}

function repoFor(review: Ticket, finding: ReviewFinding): RepoSlug {
  return finding.belongsIn === "household-ui"
    ? repoSlug(`${repoOwner(review.repo)}/${KIT_REPO}`)
    : review.repo;
}

function listing(filed: readonly Ticket[]): string {
  return filed.map((ticket) => `- ${ticketReference(ticket)} ${ticket.title}`).join("\n");
}

function closingComment(kind: "ux-review-finished" | "design-review-finished", filed: readonly Ticket[]): string {
  const noun = kind === "ux-review-finished" ? "ux review" : "design review";
  return [
    `The morning loop ran this ${noun} ticket and filed each of its ${filed.length} findings as a ${"needs-triage"} ticket:`,
    listing(filed),
  ].join("\n\n");
}

function failureNote(filed: readonly Ticket[], error: unknown): string {
  return [
    `The morning loop filed some of this review's findings as tickets, then could not finish: ${errorMessage(error)}`,
    `Filed so far:\n\n${listing(filed)}`,
  ].join("\n\n");
}
