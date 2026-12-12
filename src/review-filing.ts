import { errorMessage } from "./error-message.ts";
import { handBack } from "./hand-back.ts";
import type { HandBackEnding, HandBackPorts, HandBackRecord } from "./hand-back.ts";
import type { FindingTicketRequest, RepoSlug, Ticket } from "./ports/index.ts";
import { NEEDS_TRIAGE_LABEL, repoOwner, repoSlug, sameRepo, ticketReference } from "./ports/index.ts";
import { KIT_REPO, parseFindings } from "./review-findings.ts";
import type { ReviewFinding } from "./review-findings.ts";

/** What a UX or design review's end came to: the tickets its findings became, when it filed them. */
export interface FiledReview {
  /**
   * What became of the review ticket itself. Where `filed` is set it was
   * closed instead of handed back: `"handed-back"` then means the close went
   * through.
   */
  handedBack: HandBackRecord;
  /** The tickets the findings were filed as, in report order, once the review ticket was closed; absent when it was handed back instead. */
  filed?: Ticket[];
}

/**
 * Ends a finished UX or design review: files each finding of its report as a
 * needs-triage ticket in the repo the fix belongs in, then closes the review
 * ticket with a comment linking them all — per CONTEXT.md's "UX review
 * ticket". A report with no findings it can read, or a tracker that fails part
 * way, hands the ticket back as `handBack` always did, after commenting why and
 * listing any tickets already filed so none is lost.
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
      const { repo, request } = filingOf(ticket, finding);
      filed.push(await ports.tracker.createFindingTicket(repo, ticket, request));
    }
    await ports.tracker.closeFiledReviewTicket(ticket, closingComment(ending.kind, filed));
    return { handedBack: { outcome: "handed-back" }, filed };
  } catch (error: unknown) {
    await ports.tracker
      .comment(ticket, failureNote(filed, error))
      .catch(() => undefined);
    return { handedBack: await handBack(ports, ticket, ending) };
  }
}

/**
 * The repo that holds the kit in its own `ui/` directory, whatever the owner
 * of the review: a kit finding of a review of this exact repo is filed in it,
 * where any other repo's goes to `<its owner>/household-ui`.
 */
const KIT_HOLDER = repoSlug("nadav-alon/household");

/** The label a kit finding carries in the repo that holds the kit. */
const KIT_PACKAGE_LABEL = "pkg:ui";

/** Where a finding is filed, and what it is filed as. */
interface Filing {
  repo: RepoSlug;
  request: FindingTicketRequest;
}

function filingOf(review: Ticket, finding: ReviewFinding): Filing {
  const { title, body } = finding;
  if (finding.belongsIn !== KIT_REPO) {
    return { repo: review.repo, request: { title, body } };
  }
  return sameRepo(review.repo, KIT_HOLDER)
    ? { repo: review.repo, request: { title, body, label: KIT_PACKAGE_LABEL } }
    : { repo: repoSlug(`${repoOwner(review.repo)}/${KIT_REPO}`), request: { title, body } };
}

function listing(filed: readonly Ticket[]): string {
  return filed.map((ticket) => `- ${ticketReference(ticket)} ${ticket.title}`).join("\n");
}

function closingComment(kind: "ux-review-finished" | "design-review-finished", filed: readonly Ticket[]): string {
  const noun = kind === "ux-review-finished" ? "ux review" : "design review";
  return [
    `The morning loop ran this ${noun} ticket and filed each of its ${filed.length} findings as a ${NEEDS_TRIAGE_LABEL} ticket:`,
    listing(filed),
  ].join("\n\n");
}

function failureNote(filed: readonly Ticket[], error: unknown): string {
  const failure = `The morning loop could not finish filing this review's findings as tickets: ${errorMessage(error)}`;
  if (filed.length === 0) {
    return failure;
  }
  return [
    failure,
    `Filed so far:\n\n${listing(filed)}`,
    "Running this review again files its findings again, these included.",
  ].join("\n\n");
}
