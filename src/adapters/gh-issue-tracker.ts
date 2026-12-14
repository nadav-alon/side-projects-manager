import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type {
  ApplyReviewTicket,
  BumpTicketText,
  RecentlyClosedIssues,
  LandedAnnouncements,
  ClosedForAnnouncement,
  TriageCandidate,
  TriageDestination,
  DiscoveredTicketRequest,
  FindingTicketRequest,
  DiscoveredTicketSummary,
  HandBackOutcome,
  IssueNumber,
  IssueReference,
  IssueTracker,
  IssueUrl,
  LabelAction,
  ContentEdit,
  LabelTimelineEvent,
  OpenIssues,
  PullRequestBinding,
  PullRequestUrl,
  RebaseTicket,
  UiReviewTicketRecord,
  UiReviewKind,
  Login,
  RepoSlug,
  ReviewTicket,
  GrantRecord,
  RunSpan,
  SubIssue,
  Ticket,
  TicketPriority,
  GrantConsent,
} from "../ports/index.ts";
import { LABEL_DESCRIPTIONS, TRACKER_LABEL_DESCRIPTIONS } from "../project-labels.ts";
import {
  ANNOUNCEMENT_MARKER,
  BUMP_TICKET_LABELS,
  foreignEditSinceReady,
  isDiscoveredWhileWorking,
  READY_FOR_AGENT_LABEL,
  NEEDS_TRIAGE_LABEL,
  READY_FOR_HUMAN_LABEL,
  SPEC_REVIEW_LABEL,
  SPEC_REVIEW_SIZE_LABEL,
  TURBOABLE_LABEL,
  UX_SCRIPT_TICKET_BODY,
  UX_SCRIPT_TICKET_TITLE,
  uxScriptTicketLabels,
  GRANT_LABELS,
  type GrantLabel,
  carriesReadyDiscoveryLabel,
  isAnnounceable,
  carriesReadyForAgent,
  carriesSpecReviewLabel,
  carriesUxReviewLabel,
  carriesDesignReviewLabel,
  carriesSupertaskLabel,
  findingBody,
  findingTicketLabels,
  discoveredBody,
  discoveredTicketLabels,
  isIssueNumber,
  isIssueUrl,
  isPullRequestUrl,
  isRepoSlug,
  isTicketPriority,
  modelLabelOf,
  reviewApp,
  reviewTitle,
  applyReviewTitle,
  applyReviewBody,
  openBlockerNumbersIn,
  sameRepo,
  latestAnnouncementIn,
  sizeLabelOf,
  specReviewTitle,
  grantConsentAt,
  releaseTagOfTitle,
  repoName,
  repoOwner,
  ticketReference,
  isRepoOwner,
  isLogin,
  GHOST_LOGIN,
} from "../ports/index.ts";
import type { SummaryTracker } from "../summary.ts";
import { errorMessage } from "../error-message.ts";
import { expectField } from "./expect-field.ts";
import { MANAGER_HOME } from "./manager-home.ts";

const execFileAsync = promisify(execFile);

/**
 * How many of a project's open issues one morning reads. Counts every open
 * issue, not only eligible tickets, since ticket priority reaches a ticket
 * through issues that are not themselves eligible — so it is larger than a
 * cap on eligible tickets alone would need to be.
 */
const OPEN_ISSUE_READ_LIMIT = 300;

/** How many of a project's recently closed issues one read keeps, newest first. */
const CLOSED_ISSUE_READ_LIMIT = 200;

/**
 * How many closed tickets the Landed read fetches before leaving out those that cannot carry an
 * announcement, so they do not count toward {@link CLOSED_ISSUE_READ_LIMIT}. Where the window holds
 * more than this, the read is reported truncated.
 */
const LANDED_FETCH_LIMIT = 1000;

/**
 * Room for the reply of any closed-issue read (`readClosedIssues`, so the recently-closed read too,
 * and each batch of tickets' comments in the Landed read): bodies alone of {@link LANDED_FETCH_LIMIT}
 * tickets, or one ticket's long comments, pass Node's 1 MiB default.
 */
const CLOSED_ISSUE_READ_MAX_BUFFER = 64 * 1024 * 1024;

/** How many issues of one UI review kind, open and closed, a read lists at most. */
const UI_REVIEW_TICKET_READ_LIMIT = 300;

/**
 * The tracker port backed by the `gh` CLI, per `docs/agents/issue-tracker.md`.
 * Talks to whichever repo it is asked about; the developer's own `gh` login
 * is what authorizes it.
 *
 * `publishSummary` is the one exception: it names no repo, because `gh`
 * resolves it the same way it resolves any call this adapter does not name
 * one for — from the checkout it is run in. That checkout is `home`, named
 * here rather than inherited from the working directory, because a trigger
 * chooses its own: cron runs from the developer's home directory, where `gh`
 * finds no repository at all and the summary is lost to an invocation that
 * otherwise worked. The manager reports on itself, so the checkout it reports
 * into is its own and is not the caller's to decide.
 */
export function ghIssueTracker(
  home: string = MANAGER_HOME,
): IssueTracker & SummaryTracker {
  return {
    async publishSummary(title: string, body: string): Promise<IssueUrl> {
      const { stdout } = await execFileAsync(
        "gh",
        ["issue", "create", "--title", title, "--body", body],
        { cwd: home },
      );
      return issueUrlIn(stdout);
    },

    async listOpenIssues(repo: RepoSlug): Promise<OpenIssues> {
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        // One past what is read, so exactly that many open issues is told
        // apart from more. `gh` answers newest first, so the one dropped is
        // the oldest.
        "--limit",
        String(OPEN_ISSUE_READ_LIMIT + 1),
        "--json",
        "number,title,body,blockedBy,parent,labels,author",
      ]);

      const listed = parseIssues(stdout, repo);
      const truncated = listed.length > OPEN_ISSUE_READ_LIMIT;
      const tagLookups = new Map<string, Promise<boolean>>();
      const issues = await Promise.all(
        listed.slice(0, OPEN_ISSUE_READ_LIMIT).map(
          async ({ issue: raw, author }) => {
            const { body, blockedBy, parent, labels, ...issue } = raw;
            const stillBlocking = await asyncFilter(
              blockedBy,
              async (blocker) =>
                blocker.state === "OPEN" ||
                (await awaitsReleaseTag(blocker, tagLookups)),
            );
            const openBlockers = stillBlocking.length;
            const namedBlockers = stillBlocking.map((blocker) => ({
              repo: repoOfUrl(blocker.url),
              number: blocker.number,
            }));
            return {
              ticket: {
                repo,
                ...issue,
                ...labelDerivedTicketFields(body, labels),
                ...(isAnnounceable(labels, parent !== null) && { announceable: true as const }),
                ...(openBlockers > 0 && { openBlockers }),
              },
              eligible: carriesReadyForAgent(labels),
              author,
              labels,
              openBlockers: namedBlockers,
              openBlockerNumbers: openBlockerNumbersIn(repo, namedBlockers),
              ...(parent !== null &&
                isInRepo(parent.url, repo) && { parent: parent.number }),
            };
          },
        ),
      );
      return { issues, truncated };
    },

    async listRecentlyClosedIssues(repo: RepoSlug, since: Date): Promise<RecentlyClosedIssues> {
      const { listed, truncated } = await readClosedIssues(repo, `closed:>=${since.toISOString()} sort:closed-desc`, "", (fields, at) =>
        parseClosedAt(fields.closedAt, at),
      );
      const issues = listed.map(({ issue: { body, blockedBy: _blockedBy, parent, labels, ...issue }, extra: closedAt }) => ({
        ticket: { repo, ...issue, ...labelDerivedTicketFields(body, labels) },
        labels,
        closedAt,
        ...(parent !== null && isInRepo(parent.url, repo) && { parent: parent.number }),
      }));
      return { issues, truncated };
    },

    async listLandedAnnouncements(repo: RepoSlug, since: Date): Promise<LandedAnnouncements> {
      const { listed, truncated } = await readClosedIssues(
        repo,
        `closed:>=${since.toISOString()} reason:completed sort:closed-desc`,
        // No comments here: with up to LANDED_FETCH_LIMIT tickets they make the reply too big for
        // one read. They are fetched below, only for the tickets the filter keeps.
        ",stateReason",
        (fields, at) => ({
          closedAt: parseClosedAt(fields.closedAt, at),
          completed: fields.stateReason === "COMPLETED",
        }),
        {
          // A pull request ticket and a spec review ticket never carry an announcement. They are
          // dropped by an exact read of body and labels before the 200 are counted, so they do not
          // use up the read. A search clause cannot do this: GitHub matches phrases loosely and
          // would also drop real tickets that quote one. The read fetches wide enough to reach past
          // them: see LANDED_FETCH_LIMIT.
          keep: ({ body, labels }) => pullRequestBoundIn(body) === undefined && !carriesSpecReviewLabel(labels),
          fetchLimit: LANDED_FETCH_LIMIT,
        },
      );
      // Only tickets that completed can carry an announcement, so only theirs are read for comments.
      const completed = listed.filter(({ extra }) => extra.completed);
      const commentsByNumber = await commentsOfEach(
        repo,
        completed.map(({ issue }) => issue.number),
      );
      const announcements = completed.flatMap(({ issue: { body, blockedBy: _blockedBy, parent: _parent, labels, ...issue }, extra }) => {
        const text = latestAnnouncementIn(commentsByNumber.get(issue.number) ?? []);
        return text !== undefined
          ? [{
              ticket: { repo, ...issue, ...labelDerivedTicketFields(body, labels) },
              announcement: text,
              closedAt: extra.closedAt,
            }]
          : [];
      });
      return { announcements, truncated };
    },

    async listClosedForAnnouncement(repo: RepoSlug, since: Date): Promise<ClosedForAnnouncement> {
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "closed",
        "--search",
        `closed:>=${since.toISOString()} reason:completed sort:closed-asc`,
        "--limit",
        // One past what is read, so exactly that many is told apart from more.
        String(CLOSED_ISSUE_READ_LIMIT + 1),
        "--json",
        "number,title,body,blockedBy,parent,labels,closedAt,stateReason,comments",
      ]);
      const where = `gh issue list --repo ${repo}`;
      const listed = parseIssueList(parseJson(stdout, where), where, (fields, at) => ({
        closedAt: parseClosedAt(fields["closedAt"], at),
        completed: fields["stateReason"] === "COMPLETED",
        announced: parseCommentBodies(fields["comments"], at).some((body) =>
          body.startsWith(ANNOUNCEMENT_MARKER),
        ),
      }));
      const candidates = listed
        .filter(({ extra }) => extra.completed)
        .slice(0, CLOSED_ISSUE_READ_LIMIT)
        .map(({ issue: { body, blockedBy: _blockedBy, parent, labels, ...issue }, extra }) => ({
          ticket: {
            repo,
            ...issue,
            ...labelDerivedTicketFields(body, labels),
            ...(isAnnounceable(labels, parent !== null) && { announceable: true as const }),
          },
          body,
          closedAt: extra.closedAt,
          announced: extra.announced,
        }));
      return { candidates, truncated: listed.length > CLOSED_ISSUE_READ_LIMIT };
    },

    async listNeedsTriage(repo: RepoSlug): Promise<TriageCandidate[]> {
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--label",
        NEEDS_TRIAGE_LABEL,
        "--limit",
        String(OPEN_ISSUE_READ_LIMIT),
        "--json",
        "number,title,body,blockedBy,parent,labels,comments,updatedAt,author",
      ], { maxBuffer: CLOSED_ISSUE_READ_MAX_BUFFER });
      const where = `gh issue list --repo ${repo}`;
      return parseIssueList(parseJson(stdout, where), where, (fields, at) => ({
        author: parseLogin(fields["author"]),
        comments: parseComments(fields["comments"], at),
        updatedAt: parseInstantField(fields["updatedAt"], "updatedAt", at),
      })).map(({ issue: { body, blockedBy, parent, labels, ...issue }, extra }) => {
        const openBlockers = blockedBy
          .filter((blocker) => blocker.state === "OPEN")
          .map((blocker) => ({ repo: repoOfUrl(blocker.url), number: blocker.number }));
        return {
          ticket: {
            repo,
            ...issue,
            ...labelDerivedTicketFields(body, labels),
            ...(isAnnounceable(labels, parent !== null) && { announceable: true as const }),
            ...(openBlockers.length > 0 && { openBlockers: openBlockers.length }),
          },
          author: extra.author,
          body,
          comments: extra.comments.filter(({ author }) => isRepoOwner(repo, author)).map(({ body }) => body),
          openBlockers,
          updatedAt: extra.updatedAt,
        };
      });
    },

    async moveOutOfTriage(ticket: IssueReference, destination: TriageDestination): Promise<void> {
      await ensureLabel(ticket.repo, destination);
      await execFileAsync("gh", [
        "issue",
        "edit",
        ...issueArgs(ticket),
        "--remove-label",
        NEEDS_TRIAGE_LABEL,
        "--add-label",
        destination,
      ]);
    },

    async closeReviewTicket(
      ticket: ReviewTicket,
      comment?: string,
    ): Promise<void> {
      const args = issueArgs(ticket);

      // Close first, because closed is what makes a review un-selectable —
      // unlike `handBack`, where losing the label is what stops reselection.
      // The label removal comes after for what it alone protects: a query for
      // closed reviews, and a reopen, which would otherwise carry the ticket
      // back into the queue.
      await execFileAsync("gh", [
        "issue",
        "close",
        ...args,
        ...(comment === undefined ? [] : ["--comment", comment]),
      ]);
      await dropReadyLabelBestEffort(ticket);
    },

    async closeApplyReviewTicket(
      ticket: ApplyReviewTicket,
      comment: string,
    ): Promise<void> {
      await closeWithComment(ticket, comment);
    },

    async closeRebaseTicket(
      ticket: RebaseTicket,
      comment: string,
    ): Promise<void> {
      await closeWithComment(ticket, comment);
    },

    async createReviewTicket(
      ticket: Ticket,
      pullRequest: PullRequestUrl,
    ): Promise<Ticket> {
      // The review exists and is eligible, so the morning's work is not lost
      // even if the link fails — but it is floating free of the ticket
      // that earned it, and nothing else will notice that. The pull request
      // is named because it is the thing the morning was for, and a failure
      // here is where the developer finds out about it.
      return createLinkedTicket(ticket, {
        title: reviewTitle(ticket),
        body: reviewBody(ticket, pullRequest),
        pullRequest: { kind: "review", url: pullRequest },
        explanation: (created) =>
          `Opened #${created.number} in ${created.repo} to review ${pullRequest}, the draft pull request for #${ticket.number}`,
      });
    },

    async createApplyReviewTicket(
      ticket: Ticket,
      pullRequest: PullRequestUrl,
    ): Promise<Ticket> {
      return createLinkedTicket(ticket, {
        title: applyReviewTitle(pullRequest),
        body: applyReviewBody(ticket, pullRequest),
        pullRequest: { kind: "apply-review", url: pullRequest },
        explanation: (created) =>
          `Opened #${created.number} in ${created.repo} to apply the review on ${pullRequest}, the draft pull request for #${ticket.number}`,
      });
    },

    async createUxScriptTicket(repo: RepoSlug): Promise<Ticket> {
      const number = await createLabelledIssue(
        repo,
        UX_SCRIPT_TICKET_TITLE,
        uxScriptTicketLabels,
        UX_SCRIPT_TICKET_BODY,
      );
      return { repo, number, title: UX_SCRIPT_TICKET_TITLE };
    },

    async createSpecReviewTicket(ticket: Ticket, body: string): Promise<Ticket> {
      const title = specReviewTitle(ticket);
      await ensureLabel(ticket.repo, READY_FOR_AGENT_LABEL);
      await ensureLabel(ticket.repo, SPEC_REVIEW_LABEL);
      await ensureLabel(ticket.repo, SPEC_REVIEW_SIZE_LABEL);

      const { stdout } = await execFileAsync("gh", [
        "issue",
        "create",
        "--repo",
        ticket.repo,
        "--title",
        title,
        // Born carrying every label a selectable spec review needs, per
        // `CONTEXT.md`'s "Spec review sweep" — applied at creation, the same
        // as `createReviewTicket`'s own review, so there is no instant in
        // which it exists and is not yet eligible.
        "--label",
        READY_FOR_AGENT_LABEL,
        "--label",
        SPEC_REVIEW_LABEL,
        "--label",
        SPEC_REVIEW_SIZE_LABEL,
        "--body",
        body,
      ]);

      const specReview: Ticket = {
        repo: ticket.repo,
        number: issueNumberIn(stdout, ticket.repo),
        title,
        specReview: true,
      };

      // As `createReviewTicket`: the spec review exists and is eligible, so
      // the morning's work is not lost even if the link below fails — but it
      // is floating free of the supertask it reviews, and a failure here is
      // where the developer finds out about it.
      await linkOrExplain(
        specReview,
        ticket,
        async () => body,
        `Opened #${specReview.number} in ${specReview.repo} as a spec review for #${ticket.number}`,
      );
      return specReview;
    },

    async linkSpecReviewTicket(
      specReview: Ticket,
      supertask: Ticket,
      body: () => Promise<string>,
    ): Promise<void> {
      await linkOrExplain(
        specReview,
        supertask,
        body,
        `#${specReview.number} in ${specReview.repo} is already a spec review for #${supertask.number}`,
      );
    },

    async listSubIssues(ticket: Ticket): Promise<SubIssue[]> {
      // `--paginate`, so a supertask with more sub-issues than fit in one
      // page is read whole rather than truncated to the first — the guard
      // this feeds is the whole feature, per `CONTEXT.md`'s "Spec review
      // sweep". Filtered with `--jq` one page at a time, which is why
      // `subIssuesIn` reads newline-delimited JSON rather than one array.
      const { stdout } = await execFileAsync("gh", [
        "api",
        `repos/${ticket.repo}/issues/${ticket.number}/sub_issues`,
        "--paginate",
        "--jq",
        ".[] | {number, title, body, state, labels: [.labels[].name], repository_url}",
      ]);
      return subIssuesIn(stdout, ticket);
    },

    async listUiReviewTickets(repo: RepoSlug, kind: UiReviewKind): Promise<UiReviewTicketRecord[]> {
      // `--state all`: a closed review is the whole point. `gh` answers
      // newest first, so a project with more reviews than the limit loses
      // its oldest, which are never the last.
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "all",
        "--label",
        kind,
        "--limit",
        String(UI_REVIEW_TICKET_READ_LIMIT),
        "--json",
        "number,title,body,labels,state,createdAt,closedAt",
      ]);
      return uiReviewTicketsIn(stdout, repo, kind);
    },

    async listOpenDiscoveredTickets(ticket: Ticket): Promise<DiscoveredTicketSummary[]> {
      // Listed without `--search`: GitHub's search index lags, and a discovery
      // filed earlier in this same loop run is the one a run most needs to see.
      // `isDiscoveredWhileWorking` picks the ticket's discoveries out of the
      // newest `OPEN_ISSUE_READ_LIMIT` open issues.
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "list",
        "--repo",
        ticket.repo,
        "--state",
        "open",
        "--limit",
        String(OPEN_ISSUE_READ_LIMIT),
        "--json",
        "number,title,body",
      ]);
      return discoveredTicketsIn(stdout, ticket);
    },

    async foreignEditSinceReady(
      ticket: IssueReference,
      openedBy?: Login | null,
    ): Promise<ContentEdit | undefined> {
      if (isRepoOwner(ticket.repo, openedBy ?? null) && (await onlyDeveloperCanEdit(ticket.repo))) {
        return undefined;
      }
      const { stdout } = await execFileAsync("gh", [
        "api",
        "graphql",
        "-f",
        `query=${EDIT_HISTORY_QUERY}`,
        "-f",
        `owner=${repoOwner(ticket.repo)}`,
        "-f",
        `name=${repoName(ticket.repo)}`,
        "-F",
        `number=${ticket.number}`,
      ]);
      const { readyAt, edits } = editHistoryIn(stdout, ticket);
      return foreignEditSinceReady(ticket.repo, readyAt, edits);
    },

    async wasTurboableAt(
      ticket: Ticket,
      instant: Date,
      spans: readonly RunSpan[],
      grants: readonly GrantRecord[],
    ): Promise<GrantConsent> {
      return this.wasGrantedAt(TURBOABLE_LABEL, ticket, instant, spans, grants);
    },

    async wasGrantedAt(
      label: GrantLabel,
      ticket: Ticket,
      instant: Date,
      spans: readonly RunSpan[],
      grants: readonly GrantRecord[],
    ): Promise<GrantConsent> {
      // `--paginate`, so an issue with a longer timeline than fits one page
      // is read whole — the same reason `listSubIssues` paginates. Filtered
      // to the two event kinds a label's history is made of, so a comment or
      // a close/reopen among them never reaches `labelTimelineEventsIn` at
      // all rather than being read and then ignored.
      const { stdout } = await execFileAsync("gh", [
        "api",
        `repos/${ticket.repo}/issues/${ticket.number}/timeline`,
        "--paginate",
        "--jq",
        '.[] | select(.event == "labeled" or .event == "unlabeled") | {event, label: .label.name, created_at}',
      ]);
      const events = labelTimelineEventsIn(stdout, ticket);
      return grantConsentAt(label, ticket, events, instant, spans, grants);
    },

    async handBack(ticket: Ticket, comment: string): Promise<HandBackOutcome> {
      const args = issueArgs(ticket);

      // Checked first, and before any write: a ticket an overlapping run
      // already closed is not this run's to comment on or relabel, and a
      // ready-for-human added after the fact would put a closed ticket back
      // in front of the developer for work that is already done.
      if (await isClosed(ticket)) {
        return "already-closed";
      }

      // Three calls in the order they degrade best, because `gh` gives no way
      // to do them as one and any of them can be the one that fails. The
      // grant strip after them is a best-effort tail, not part of that order.
      //
      // The comment goes first: it needs nothing to exist beforehand, and a
      // developer who reads why the morning stopped is served even if the
      // labels then go wrong. Losing ready-for-agent comes next, since that
      // alone is what stops the ticket being selected tomorrow and every
      // morning after. Gaining ready-for-human comes last, because it is the
      // only one that needs a label to exist — and by then the ticket is
      // commented on and out of the queue, which is the part that matters.
      await postComment(ticket, comment);
      await execFileAsync("gh", [
        "issue",
        "edit",
        ...args,
        "--remove-label",
        READY_FOR_AGENT_LABEL,
      ]);
      // Nothing else in the manager creates ready-for-human, and a project
      // that has never used it by hand would refuse the edit below — leaving
      // the ticket out of the queue and in no other, which is exactly the
      // ticket nobody is told about.
      await ensureLabel(ticket.repo, READY_FOR_HUMAN_LABEL);
      try {
        await execFileAsync("gh", [
          "issue",
          "edit",
          ...args,
          "--add-label",
          READY_FOR_HUMAN_LABEL,
        ]);
      } catch (error) {
        // Warned about rather than raised, now that the label exists and only
        // something unforeseen can refuse it. By this point the ticket is
        // commented on and no longer eligible, which is the whole of the
        // guarantee; a caller told this failed would report that the ticket
        // was not handed back, and the developer would put ready-for-agent
        // back on a ticket that is meant to stay off it.
        console.warn(
          `${ticket.repo}#${ticket.number} is out of the queue but not labelled ${READY_FOR_HUMAN_LABEL}: ${errorMessage(error)}`,
        );
      }
      // Last, and best effort: a per-ticket grant is one round's consent, so
      // the next round starts without it and a human grants it afresh. A
      // grant left on the ticket could not be re-applied next round, so the
      // gate would have no fresh `labeled` event for it to match. Only the
      // grants the ticket carries come off: a repo may never have created
      // one, and `gh` refuses to remove a label that does not exist.
      try {
        const { stdout } = await execFileAsync("gh", [
          "issue",
          "view",
          ...args,
          "--json",
          "labels",
          "--jq",
          ".labels[].name",
        ]);
        const carried = new Set(stdout.split("\n").map((name) => name.trim()));
        const held = GRANT_LABELS.filter((grant) => carried.has(grant));
        if (held.length > 0) {
          await execFileAsync("gh", ["issue", "edit", ...args, "--remove-label", held.join(",")]);
        }
      } catch (error) {
        console.warn(
          `${ticket.repo}#${ticket.number} is handed back but its grants could not be removed: ${errorMessage(error)}`,
        );
      }
      return "handed-back";
    },

    async comment(ticket: Ticket, comment: string): Promise<void> {
      await postComment(ticket, comment);
    },

    async labelTurboable(ticket: IssueReference): Promise<void> {
      await this.labelGranted(ticket, TURBOABLE_LABEL);
    },

    async labelGranted(ticket: IssueReference, label: GrantLabel): Promise<void> {
      await ensureLabel(ticket.repo, label);
      await execFileAsync("gh", ["issue", "edit", ...issueArgs(ticket), "--add-label", label]);
    },

    async createBumpTicket(repo: RepoSlug, { title, body }: BumpTicketText): Promise<Ticket> {
      for (const label of BUMP_TICKET_LABELS) {
        await ensureLabel(repo, label);
      }
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "create",
        "--repo",
        repo,
        "--title",
        title,
        ...BUMP_TICKET_LABELS.flatMap((label) => ["--label", label]),
        "--body",
        body,
      ]);
      return { repo, number: issueNumberIn(stdout, repo), title };
    },

    async rewriteTicket(ticket: IssueReference, { title, body }: BumpTicketText): Promise<void> {
      await execFileAsync("gh", [
        "issue",
        "edit",
        ...issueArgs(ticket),
        "--title",
        title,
        "--body",
        body,
      ]);
    },

    async closeBumpTicket(ticket: Ticket, comment: string): Promise<void> {
      await closeWithComment(ticket, comment);
    },

    async createFindingTicket(
      repo: RepoSlug,
      review: Ticket,
      finding: FindingTicketRequest,
    ): Promise<Ticket> {
      const number = await createLabelledIssue(
        repo,
        finding.title,
        findingTicketLabels(finding),
        findingBody(review, finding.body),
      );
      return { repo, number, title: finding.title };
    },

    async closeFiledReviewTicket(ticket: Ticket, comment: string): Promise<void> {
      await closeWithComment(ticket, comment);
      await dropReadyLabelBestEffort(ticket);
    },

    async createDiscoveredTicket(
      ticket: Ticket,
      discovery: DiscoveredTicketRequest,
    ): Promise<Ticket> {
      const ready = discovery.ready === true;
      const body = discoveredBody(ticket, discovery.body);
      const number = await createLabelledIssue(
        ticket.repo,
        discovery.title,
        discoveredTicketLabels(ready),
        body,
      );

      const discovered: Ticket = {
        repo: ticket.repo,
        number,
        title: discovery.title,
        ...(ready && { readyDiscovery: true }),
      };

      if (discovery.blocking === true) {
        try {
          await blockOn(ticket, discovered);
        } catch (error) {
          // The discovery is not lost — it exists and is triageable — but
          // nobody was told to wait on it, which is the whole point of
          // asking for the edge. Named here because this is the only place
          // the developer learns the created issue and the refused edge
          // both.
          throw new Error(
            `Opened #${discovered.number} in ${discovered.repo} but could not block #${ticket.number} by it: ${errorMessage(error)}`,
          );
        }
      }

      if (discovery.subIssueOf !== undefined) {
        // Warned about rather than raised: the ticket exists, and for a
        // prerequisite already blocks, so throwing would have the router
        // record the discovery as refused — and, for a suggestion, leave the
        // "at most the first suggestion" cap unspent. The link is only the
        // best-effort part.
        try {
          await linkOrExplain(
            discovered,
            discovery.subIssueOf,
            async () => body,
            `Opened #${discovered.number} in ${discovered.repo}`,
          );
        } catch (error) {
          console.warn(errorMessage(error));
        }
      }

      return discovered;
    },

    async blockOnIfOpen(ticket: Ticket, prerequisite: IssueReference): Promise<boolean> {
      if (!(await issueIsOpen(prerequisite))) {
        return false;
      }
      await blockOn(ticket, prerequisite);
      return true;
    },

    async hasDeveloperDecisionSince(ticket: IssueReference, since: Date): Promise<boolean> {
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "view",
        ...issueArgs(ticket),
        "--json",
        "comments",
        "--jq",
        `[.comments[] | select((.author.login // "" | ascii_downcase) == ${JSON.stringify(repoOwner(ticket.repo).toLowerCase())}) | select(.body | startswith("Decision (developer,")) | .createdAt] | map(select(. >= "${since.toISOString().slice(0, 19)}Z")) | length > 0`,
      ]);
      const answered = stdout.trim();
      if (answered !== "true" && answered !== "false") {
        throw new Error(
          `gh issue view ${ticket.repo}#${ticket.number}: expected true or false, got ${JSON.stringify(answered)}`,
        );
      }
      return answered === "true";
    },

    async ignoredDecisionAuthorsSince(ticket: IssueReference, since: Date): Promise<Login[]> {
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "view",
        ...issueArgs(ticket),
        "--json",
        "comments",
        "--jq",
        `[.comments[] | select((.author.login // "" | ascii_downcase) != ${JSON.stringify(repoOwner(ticket.repo).toLowerCase())}) | select(.body | startswith("Decision (developer,")) | select(.createdAt >= "${since.toISOString().slice(0, 19)}Z") | .author.login // "${GHOST_LOGIN}"]`,
      ]);
      const where = `gh issue view ${ticket.repo}#${ticket.number}`;
      const authors = parseJson(stdout, where);
      if (!Array.isArray(authors) || !authors.every((author) => typeof author === "string" && isLogin(author))) {
        throw new Error(`${where}: expected a list of logins, got ${stdout.trim()}`);
      }
      return authors as Login[];
    },

    async returnHandedBack(ticket: IssueReference): Promise<void> {
      await ensureLabel(ticket.repo, READY_FOR_AGENT_LABEL);
      await execFileAsync("gh", [
        "issue",
        "edit",
        ...issueArgs(ticket),
        "--remove-label",
        READY_FOR_HUMAN_LABEL,
        "--add-label",
        READY_FOR_AGENT_LABEL,
      ]);
    },

    async isWaitingOnDeveloper(ticket: IssueReference): Promise<boolean> {
      let stdout: string;
      try {
        ({ stdout } = await execFileAsync("gh", [
          "issue",
          "view",
          ...issueArgs(ticket),
          "--json",
          "state,labels",
          "--jq",
          `.state == "OPEN" and any(.labels[]; .name == "${READY_FOR_HUMAN_LABEL}")`,
        ]));
      } catch (error) {
        if (issueNotFound(error)) {
          return false;
        }
        throw error;
      }

      const waiting = stdout.trim();
      switch (waiting) {
        case "true":
          return true;
        case "false":
          return false;
        default:
          throw new Error(
            `gh issue view ${ticket.repo}#${ticket.number}: expected true or false, got ${JSON.stringify(waiting)}`,
          );
      }
    },

    async hasAnnouncementComment(ticket: IssueReference): Promise<boolean> {
      const { stdout } = await execFileAsync("gh", [
        "issue",
        "view",
        ...issueArgs(ticket),
        "--json",
        "comments",
        "--jq",
        `any(.comments[]; .body | startswith("${ANNOUNCEMENT_MARKER}"))`,
      ]);
      return stdout.trim() === "true";
    },
  };
}

/**
 * Posts `comment` on `ticket`, the shape `handBack`'s own first call and
 * `comment` share.
 */
async function postComment(ticket: Ticket, comment: string): Promise<void> {
  await execFileAsync("gh", [
    "issue",
    "comment",
    ...issueArgs(ticket),
    "--body",
    comment,
  ]);
}

/**
 * Adds a native `blocked_by` edge so `ticket` is blocked by `blocker`, keyed
 * on `blocker`'s database id — what the endpoint takes, never its `#number`
 * or node id, per `docs/agents/issue-tracker.md`. `blocker` names only a repo
 * and a number: nothing else about it is read.
 */
async function blockOn(ticket: Ticket, blocker: IssueReference): Promise<void> {
  const id = await issueIdOf(blocker);
  await execFileAsync("gh", [
    "api",
    "--method",
    "POST",
    `repos/${ticket.repo}/issues/${ticket.number}/dependencies/blocked_by`,
    "-F",
    `issue_id=${id}`,
  ]);
}

/**
 * Closes an issue as completed with a comment, the shape `closeApplyReviewTicket`,
 * `closeRebaseTicket` and `closeBumpTicket` share — the ticket kind is theirs
 * to keep apart, since each answers to its own port method, but the `gh` call
 * underneath is identical.
 */
/**
 * Removes `READY_FOR_AGENT_LABEL` from a ticket just closed. Warned about
 * rather than raised, the way handBack's own trailing label edit is: the close
 * already succeeded, so a caller told this failed would report the ticket as
 * not closed, sending the developer to close a ticket that is already done —
 * and never naming the actual fault, a closed ticket still carrying
 * ready-for-agent.
 */
async function dropReadyLabelBestEffort(ticket: IssueReference & { repo: RepoSlug }): Promise<void> {
  try {
    await execFileAsync("gh", [
      "issue",
      "edit",
      ...issueArgs(ticket),
      "--remove-label",
      READY_FOR_AGENT_LABEL,
    ]);
  } catch (error) {
    console.warn(
      `${ticket.repo}#${ticket.number} is closed but still labelled ${READY_FOR_AGENT_LABEL}: ${errorMessage(error)}`,
    );
  }
}

async function closeWithComment(
  ticket: Ticket,
  comment: string,
): Promise<void> {
  await execFileAsync("gh", [
    "issue",
    "close",
    "--repo",
    ticket.repo,
    String(ticket.number),
    "--reason",
    "completed",
    "--comment",
    comment,
  ]);
}

/**
 * The `gh` argv fragment that names `ticket` to a subcommand: the number and
 * the repo it lives in, both of which every per-ticket call needs since `gh`
 * does not infer a repo from a bare number.
 */
function issueArgs(ticket: IssueReference): string[] {
  return [String(ticket.number), "--repo", ticket.repo];
}

/**
 * Whether `ticket` is closed on the tracker right now.
 *
 * A read that fails outright — a rate limit, a network blip — says nothing
 * about the ticket, so it is treated as open: `handBack`'s three writes below
 * are the ones this check must not add a new way to refuse an open ticket's
 * hand-back on. A read that succeeds is narrowed to the two states `gh`
 * reports, or thrown on naming the offending value, since a value neither
 * open nor closed is not something this can safely default either way.
 */
async function isClosed(ticket: Ticket): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("gh", [
      "issue",
      "view",
      ...issueArgs(ticket),
      "--json",
      "state",
      "--jq",
      ".state",
    ]));
  } catch {
    return false;
  }

  const state = stdout.trim();
  switch (state) {
    case "OPEN":
      return false;
    case "CLOSED":
      return true;
    default:
      throw new Error(
        `gh issue view ${ticket.repo}#${ticket.number}: "state" was neither OPEN nor CLOSED: ${JSON.stringify(state)}`,
      );
  }
}

/**
 * Whether `gh`'s own error for `reference` says there is no such issue or
 * pull request — the CLI's wording for a number that never existed, was
 * transferred away, or belongs to a repo `reference` does not name. What
 * `issueIsOpen` reads to answer `false` for a missing prerequisite rather
 * than raising, the same distinction `subIssuesUnavailable` draws for a
 * different endpoint's own not-found shape.
 */
function issueNotFound(error: unknown): boolean {
  return /Could not resolve to an issue or pull request/.test(errorMessage(error));
}

/**
 * Whether `reference` is open right now: `false` for a closed issue and,
 * unlike `isClosed`, for one that does not exist at all — `blockOnIfOpen`
 * needs the two told apart from an unrelated read failure, which is left to
 * throw and reach the discovery as a refusal, per `CONTEXT.md`'s "Discovery".
 */
async function issueIsOpen(reference: IssueReference): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("gh", [
      "issue",
      "view",
      ...issueArgs(reference),
      "--json",
      "state",
      "--jq",
      ".state",
    ]));
  } catch (error) {
    if (issueNotFound(error)) {
      return false;
    }
    throw error;
  }

  const state = stdout.trim();
  switch (state) {
    case "OPEN":
      return true;
    case "CLOSED":
      return false;
    default:
      throw new Error(
        `gh issue view ${reference.repo}#${reference.number}: "state" was neither OPEN nor CLOSED: ${JSON.stringify(state)}`,
      );
  }
}

/**
 * Creates `label` where the project has none, because `gh issue create
 * --label` and `gh issue edit --add-label` both refuse outright against a
 * label that does not exist — and a project can pass selection without either,
 * since `gh issue list --label` tolerates a missing one.
 *
 * Best effort: the answer that matters is whether the label exists afterwards,
 * and a project that already has one — every project the developer triages by
 * hand — answers here with a failure that means it is already there. A refusal
 * for any other reason surfaces a moment later, from the call that actually
 * needs the label.
 */
/**
 * Opens an issue in `repo` carrying `labels`, each ensured to exist first,
 * and answers its number. Every label a caller names is already a key of
 * `LABEL_DESCRIPTIONS` or `TRACKER_LABEL_DESCRIPTIONS`; the cast trades that
 * for one place both this tracker and the fake build the set from.
 */
async function createLabelledIssue(
  repo: RepoSlug,
  title: string,
  labelNames: readonly string[],
  body: string,
): Promise<IssueNumber> {
  const labels = labelNames as unknown as TrackerLabel[];
  for (const label of labels) {
    await ensureLabel(repo, label);
  }
  const { stdout } = await execFileAsync("gh", [
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    ...labels.flatMap((label) => ["--label", label]),
    "--body",
    body,
  ]);
  return issueNumberIn(stdout, repo);
}

/** A label the tracker creates on demand: one `new-project` scaffolds, or one only the tracker applies. */
type TrackerLabel = keyof typeof LABEL_DESCRIPTIONS | keyof typeof TRACKER_LABEL_DESCRIPTIONS;

function labelDescription(label: TrackerLabel): string {
  return label in LABEL_DESCRIPTIONS
    ? LABEL_DESCRIPTIONS[label as keyof typeof LABEL_DESCRIPTIONS]
    : TRACKER_LABEL_DESCRIPTIONS[label as keyof typeof TRACKER_LABEL_DESCRIPTIONS];
}

async function ensureLabel(
  repo: RepoSlug,
  label: TrackerLabel,
): Promise<void> {
  await execFileAsync("gh", [
    "label",
    "create",
    label,
    "--repo",
    repo,
    "--description",
    labelDescription(label),
  ]).catch(() => undefined);
}

/**
 * What the review ticket asks for. The pull request is named as a URL rather
 * than a number: it is the one thing the reviewing run cannot work out for
 * itself, and the ticket is the only place it is written down.
 */
export function reviewBody(ticket: Ticket, pullRequest: PullRequestUrl): string {
  return `Review ${pullRequest}, the draft pull request opened for #${ticket.number}.`;
}

/**
 * The line `reviewBody` writes, read back on a later morning's fresh process.
 * Matched per line rather than against the whole body: `linkToParent`'s
 * fallback prepends `Part of #N.` ahead of it where sub-issues are
 * unavailable, so the review sentence is not always the entire body.
 */
const REVIEW_BODY = /^Review (\S+), the draft pull request opened for #\d+\.$/m;

/**
 * The line the apply-review workflow writes — never this adapter, and never
 * by hand — read back the same way `REVIEW_BODY` is: matched per line, so it
 * survives beside a `Part of #N.` line or any other the body carries.
 */
const APPLY_REVIEW_BODY =
  /^Apply the review on (\S+), the draft pull request opened for #\d+\.$/m;

/**
 * The line the `/rebase` workflow writes — never this adapter, and never by
 * hand — read back the same way `REVIEW_BODY` and `APPLY_REVIEW_BODY` are:
 * matched per line, so it survives beside a `Part of #N.` line or any other
 * the body carries. Unlike those two, its pull request need not be a draft —
 * `/rebase` works on either — so the line a freshly opened rebase ticket
 * carries does not say "draft". The `draft `-prefixed wording still matches
 * too: `rebase.sh` reaches a project only at scaffold time, so a project
 * scaffolded before this line dropped "draft" goes on writing it.
 */
const REBASE_BODY =
  /^Rebase (\S+), the (?:draft )?pull request opened for #\d+\.$/m;

/**
 * The pull request an issue's body binds it to, and which of the three bound
 * kinds, or undefined where `body` carries none of the three lines — which is
 * what makes a fresh `listOpenIssues` able to tell a review, an apply-review
 * or a rebase ticket from an implementation ticket, and the three apart from
 * each other: the association `createReviewTicket` returned in the same
 * process is gone by the next morning, and the body is the only place it
 * survives.
 *
 * A well-formed review line wins over the other two, and a well-formed
 * apply-review line wins over a rebase line: a body carrying more than one
 * reads as the earliest kind checked. A line with a malformed URL binds
 * nothing, so a well-formed line of another kind beside it still binds the
 * body.
 */
function pullRequestBoundIn(body: string): PullRequestBinding | undefined {
  return (
    bindingMatching(REVIEW_BODY, "review", body) ??
    bindingMatching(APPLY_REVIEW_BODY, "apply-review", body) ??
    bindingMatching(REBASE_BODY, "rebase", body)
  );
}

/**
 * A `kind` binding to the pull request `pattern` captures in `body`, only
 * where the capture is a well-formed pull request URL: a line that matches
 * with a malformed URL is undefined, the same as no line at all.
 */
function bindingMatching(
  pattern: RegExp,
  kind: PullRequestBinding["kind"],
  body: string,
): PullRequestBinding | undefined {
  const url = pattern.exec(body)?.[1];
  return url !== undefined && isPullRequestUrl(url)
    ? { kind, url }
    : undefined;
}

/**
 * Opens a `READY_FOR_AGENT_LABEL` issue in `parent`'s repo, bound to its
 * pull request, and links it to `parent` as a sub-issue: what a review ticket
 * and an apply-review ticket both are. `explanation` names what already
 * happened, for a refused link. The label is applied at creation rather than
 * after, so there is no instant in which the ticket exists and is not yet
 * eligible.
 */
async function createLinkedTicket(
  parent: Ticket,
  opening: {
    title: string;
    body: string;
    pullRequest: PullRequestBinding;
    explanation: (created: Ticket) => string;
  },
): Promise<Ticket> {
  await ensureLabel(parent.repo, READY_FOR_AGENT_LABEL);

  const { stdout } = await execFileAsync("gh", [
    "issue",
    "create",
    "--repo",
    parent.repo,
    "--title",
    opening.title,
    "--label",
    READY_FOR_AGENT_LABEL,
    "--body",
    opening.body,
  ]);

  const created: Ticket = {
    repo: parent.repo,
    number: issueNumberIn(stdout, parent.repo),
    title: opening.title,
    pullRequest: opening.pullRequest,
  };
  await linkOrExplain(created, parent, async () => opening.body, opening.explanation(created));
  return created;
}

/**
 * {@link linkToParent}, wrapped with the one failure shape every caller that
 * links a freshly created or found ticket needs: `opening` names what already
 * happened — the child exists, or was found — up to "but could not link it
 * to #N", which this appends itself.
 */
async function linkOrExplain(
  child: Ticket,
  parent: Ticket,
  body: () => Promise<string>,
  opening: string,
): Promise<void> {
  try {
    await linkToParent(child, parent, body);
  } catch (error) {
    throw new Error(
      `${opening}, but could not link it to #${parent.number}: ${errorMessage(error)}`,
    );
  }
}

/**
 * Hangs `child` off `parent` as a sub-issue, the relationship GitHub shows in
 * its own UI — the review a review ticket earns, or the spec review a
 * supertask earns.
 *
 * Where sub-issues are unavailable — an older GitHub Enterprise, a token
 * without the scope — the relationship goes into `child`'s own body instead,
 * per `docs/agents/issue-tracker.md`: `body`, the one `child` was created
 * with, prefixed with a `Part of …` reference — see {@link parentReference}
 * for its exact form. Only where they are unavailable: a refusal, a rate
 * limit or a dropped connection is a tracker that has sub-issues and could
 * not be asked, and writing the reference into the body would answer it by
 * quietly downgrading the relationship forever.
 *
 * `body` is called at most once, and only in that fallback: where sub-issues
 * are native, as they ordinarily are, the POST alone links `child`, and a
 * caller that only ever composes `body` for this one unlikely path is spared
 * composing it on every other.
 *
 * Only `child`'s own body: the parent is a ticket the developer wrote and
 * this is not the place to edit it.
 */
async function linkToParent(
  child: Ticket,
  parent: Ticket,
  body: () => Promise<string>,
): Promise<void> {
  const id = await issueIdOf(child);

  try {
    await execFileAsync("gh", [
      "api",
      "--method",
      "POST",
      `repos/${parent.repo}/issues/${parent.number}/sub_issues`,
      "-F",
      `sub_issue_id=${id}`,
    ]);
  } catch (error) {
    if (!subIssuesUnavailable(error)) {
      throw error;
    }
    await execFileAsync("gh", [
      "issue",
      "edit",
      ...issueArgs(child),
      "--body",
      `Part of ${parentReference(child, parent)}.\n\n${await body()}`,
    ]);
  }
}

/**
 * How `linkToParent`'s fallback names `parent` in `child`'s own body: a bare
 * `#N`, the same short form the rest of the manager writes, where `child`
 * and `parent` share a repo — GitHub resolves a bare number against the
 * body's own repo, which is the right one there. Where they differ, a bare
 * number would resolve against `child`'s repo instead and name the wrong
 * issue, so `owner/repo#N` is written instead, which GitHub also auto-links.
 */
function parentReference(child: Ticket, parent: Ticket): string {
  return sameRepo(child.repo, parent.repo)
    ? `#${parent.number}`
    : `${parent.repo}#${parent.number}`;
}

/**
 * Whether a failed sub-issues POST says the endpoint isn't there, which is how
 * a tracker without sub-issues answers: 404 where it was never served, 410
 * where it once was. Anything else — 403, 422, a rate limit, a socket — is a
 * tracker that has them and did not answer.
 */
function subIssuesUnavailable(error: unknown): boolean {
  return /\(HTTP (?:404|410)\)/.test(errorMessage(error));
}

declare const issueIdBrand: unique symbol;

/**
 * An issue's database id, which is what the sub-issues endpoint takes — not
 * the `#number` it is known by, and not its node id. Branded because both are
 * numbers and only one of them is this: handed the wrong one, the endpoint
 * links whatever issue happens to hold that id.
 */
type IssueId = number & { readonly [issueIdBrand]: true };

/** The guard, for the id as the tracker answers with it. */
function isIssueId(value: number): value is IssueId {
  // Positive, because `Number("")` is `0` and `0` is an integer: an empty
  // answer would otherwise be POSTed as an id and refused, reaching the
  // developer as a tracker without sub-issues rather than as the empty answer
  // it was.
  return Number.isInteger(value) && value > 0;
}

/** The constructor: narrows, or throws naming the offending value. */
function issueId(value: number): IssueId {
  if (!isIssueId(value)) {
    throw new Error(`${value} is not an issue id.`);
  }
  return value;
}

/** Asks the tracker for `reference`'s database id. */
async function issueIdOf(reference: IssueReference): Promise<IssueId> {
  const { stdout } = await execFileAsync("gh", [
    "api",
    `repos/${reference.repo}/issues/${reference.number}`,
    "--jq",
    ".id",
  ]);

  const answer = stdout.trim();
  try {
    return issueId(Number(answer));
  } catch {
    // Named rather than rethrown: what the developer needs is which call
    // answered with what, and `Number("")` is `0` rather than the nothing it
    // came from.
    throw new Error(
      `gh api repos/${reference.repo}/issues/${reference.number}: "id" was not an issue id: ${JSON.stringify(answer)}`,
    );
  }
}

/**
 * `gh issue create`'s new issue URL, read out of `stdout` rather than
 * required to be the whole of it: a wrapper's banner or a `gh` notice ahead
 * of it must not turn a create that succeeded into one this reports as
 * failed.
 */
function issueUrlIn(stdout: string): IssueUrl {
  const trimmed = stdout.trim();
  const match = /\S*\/issues\/\d+$/.exec(trimmed);
  const url = match?.[0];
  if (url === undefined || !isIssueUrl(url)) {
    throw new Error(
      `gh issue create: expected the new issue's URL, got: ${trimmed}`,
    );
  }
  return url;
}

/** `gh issue create --repo`'s new issue, as its number rather than its URL. */
function issueNumberIn(stdout: string, repo: RepoSlug): IssueNumber {
  let url: IssueUrl;
  try {
    url = issueUrlIn(stdout);
  } catch {
    throw new Error(
      `gh issue create --repo ${repo}: expected the new issue's URL, got: ${stdout.trim()}`,
    );
  }
  const number = Number(/\/issues\/(\d+)$/.exec(url)![1]);
  if (!isIssueNumber(number)) {
    throw new Error(
      `gh issue create --repo ${repo}: the new issue's URL named a number that is not a positive integer: ${url}`,
    );
  }
  return number;
}

/**
 * A label naming one ticket priority level: `priority:1`, `priority:2` or
 * `priority:3`. Matched without regard to case, as GitHub matches label names,
 * so `Priority:2` is the same label rather than one silently ignored.
 */
const TICKET_PRIORITY_LABEL = /^priority:([123])$/i;

/**
 * The level the priority labels among `labels` name: the smallest, since an
 * issue labelled with several counts as its most urgent. Any other `priority:`
 * label is ignored rather than refused — it is the developer's typo, and an
 * issue that fails to list would cost the whole project its morning.
 */
function priorityLabelIn(labels: string[]): TicketPriority | undefined {
  const levels = labels
    .map((label) => Number(TICKET_PRIORITY_LABEL.exec(label)?.[1]))
    .filter(isTicketPriority);
  return levels.length > 0
    ? levels.reduce((smallest, level) => (level < smallest ? level : smallest))
    : undefined;
}

/**
 * Whether the issue at `url` lives in `repo`. Read from the URL, since that is
 * the one place `gh` names a linked issue's repo; owner and repo names are
 * matched without regard to case, as GitHub matches them.
 */
function isInRepo(url: string, repo: RepoSlug): boolean {
  return sameRepo(repoPathOf(url), repo);
}

/** The `owner/name` the issue URL `url` names, as the one parse both repo readers share. */
function repoPathOf(url: string): string {
  const [owner, name] = parseUrlPath(url) ?? [];
  return `${owner}/${name}`;
}

/**
 * The repo of the issue at `url`, read from the URL as `isInRepo` does.
 * Throws naming `url` when it does not name one, since a blocker with no repo
 * cannot be named.
 */
function repoOfUrl(url: string): RepoSlug {
  const repo = repoPathOf(url);
  if (!isRepoSlug(repo)) {
    throw new Error(`Not an issue URL naming its repo: ${JSON.stringify(url)}`);
  }
  return repo;
}

/** The members of `items` for which `keep` answers true, in order. */
async function asyncFilter<T>(
  items: readonly T[],
  keep: (item: T) => Promise<boolean>,
): Promise<T[]> {
  const kept = await Promise.all(items.map(keep));
  return items.filter((_, index) => kept[index]);
}

/**
 * Whether a closed blocker is a release ticket whose tag is not yet pushed to
 * its repo: the release's work is done but nothing can pin it, so what it
 * blocks must keep waiting. A lookup that fails for any reason — a missing
 * tag, a rate limit, a 5xx, a socket — reads as waiting, so a failure holds
 * back what the release blocks and nothing else. One lookup per repo and tag,
 * shared through `lookups`.
 */
function awaitsReleaseTag(
  blocker: RawBlocker,
  lookups: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const tag =
    blocker.title === undefined ? undefined : releaseTagOfTitle(blocker.title);
  if (tag === undefined) {
    return Promise.resolve(false);
  }
  const path = `repos/${repoOfUrl(blocker.url)}/git/ref/tags/${tag}`;
  let lookup = lookups.get(path);
  if (lookup === undefined) {
    lookup = execFileAsync("gh", ["api", path]).then(
      () => false,
      () => true,
    );
    lookups.set(path, lookup);
  }
  return lookup;
}

/**
 * The issues in `stdout` — `gh issue list --json number,title,body`'s answer
 * — whose body `isDiscoveredWhileWorking` for `ticket`, as the number and
 * title a run is shown.
 */
function discoveredTicketsIn(stdout: string, ticket: Ticket): DiscoveredTicketSummary[] {
  const listed: unknown = JSON.parse(stdout);
  if (!Array.isArray(listed)) {
    throw new Error("gh issue list did not answer with a JSON array");
  }
  const found: DiscoveredTicketSummary[] = [];
  for (const [index, entry] of listed.entries()) {
    const { number, title, body } = (entry ?? {}) as Record<string, unknown>;
    if (typeof number !== "number" || !isIssueNumber(number) || typeof title !== "string" || typeof body !== "string") {
      throw new Error(`gh issue list: issue ${index + 1} lacks a number, title and body`);
    }
    if (isDiscoveredWhileWorking(body, ticket)) {
      found.push({ number, title });
    }
  }
  return found;
}

/**
 * The repo a REST `repository_url` names — `https://api.github.com/repos/
 * <owner>/<repo>` — as a `RepoSlug`. Thrown naming `at`, the same as any other
 * malformed answer `subIssuesIn` refuses: `gh` itself would never shape one
 * differently, but a tracker that did must be refused loudly rather than
 * handed on as a `Ticket`.
 */
function repoInUrl(url: string, at: string): RepoSlug {
  const segments = parseUrlPath(url);
  const slug = segments?.[0] === "repos" ? `${segments[1]}/${segments[2]}` : "";
  if (!isRepoSlug(slug)) {
    throw new Error(
      `${at}: "repository_url" was not shaped like .../repos/owner/repo: ${JSON.stringify(url)}`,
    );
  }
  return slug;
}

/** `url`'s own path segments, or undefined where `url` is not a well-formed URL at all. */
function parseUrlPath(url: string): string[] | undefined {
  try {
    return new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * The ticket fields `listOpenIssues` and `subIssuesIn` both read the same way
 * from an issue's own body and labels: whether it is bound to a pull request,
 * its model, priority and size labels, and whether it carries the supertask,
 * spec review, ux-review or design-review label. The one place both readers build them, so a
 * label-derived fact added to only one of them can't happen.
 *
 * `specReview` is only meaningful where `pullRequest` is absent —
 * `ticketKind` always prefers the pull request binding's own kind — but read
 * unconditionally, the same way `supertask` is: the tracker reports the
 * fact, and it is `ticketKind`'s job to weigh it.
 *
 * `readyDiscovery` is read unconditionally too, the same way: whatever kind
 * of ticket this is, whether it carries the ready discovery label is a fact
 * about its origin, not about its current kind.
 */
function labelDerivedTicketFields(
  body: string,
  labels: string[],
): Pick<
  Ticket,
  | "pullRequest"
  | "modelLabel"
  | "priority"
  | "sizeLabel"
  | "supertask"
  | "specReview"
  | "uxReview"
  | "designReview"
  | "readyDiscovery"
> {
  const pullRequest = pullRequestBoundIn(body);
  const modelLabel = modelLabelOf(labels);
  const priority = priorityLabelIn(labels);
  const sizeLabel = sizeLabelOf(labels);
  const supertask = carriesSupertaskLabel(labels);
  const specReview = carriesSpecReviewLabel(labels);
  const uxReview = carriesUxReviewLabel(labels);
  const designReview = carriesDesignReviewLabel(labels);
  const readyDiscovery = carriesReadyDiscoveryLabel(labels);
  return {
    ...(supertask && { supertask }),
    ...(specReview && { specReview }),
    ...(uxReview && { uxReview }),
    ...(designReview && { designReview }),
    ...(readyDiscovery && { readyDiscovery }),
    ...(pullRequest !== undefined && { pullRequest }),
    ...(modelLabel !== undefined && { modelLabel }),
    ...(priority !== undefined && { priority }),
    ...(sizeLabel !== undefined && { sizeLabel }),
  };
}

/**
 * One sub-issue as `gh api repos/<repo>/issues/<n>/sub_issues --paginate
 * --jq '.[] | {number, title, body, state, labels: [.labels[].name],
 * repository_url}'` reports it, one per line — the REST API's own issue
 * shape, unlike `RawIssue`'s GraphQL one, so `state` reads lowercase `open`
 * or `closed` rather than `OPEN` or `CLOSED`.
 *
 * `repositoryUrl` is read rather than assumed to be `parent`'s own repo: a
 * sub-issue can live in another repo under the same owner, and GitHub's own
 * REST issue shape carries which one it is on every issue it returns.
 */
interface RawSubIssue {
  number: IssueNumber;
  title: string;
  body: string;
  state: string;
  labels: string[];
  repositoryUrl: string;
}

/**
 * The reviews `gh issue list --state all --json …` lists. A closed one
 * carries the `closedAt` it reports; an open one none, since `gh` answers an
 * open issue's `closedAt` with the zero time rather than leaving it out.
 */
function uiReviewTicketsIn(stdout: string, repo: RepoSlug, kind: UiReviewKind): UiReviewTicketRecord[] {
  const where = `gh issue list --repo ${repo} --label ${kind} --state all`;
  let issues: unknown;
  try {
    issues = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`${where}: did not return JSON: ${errorMessage(error)}`);
  }
  if (!Array.isArray(issues)) {
    throw new Error(`${where}: expected a JSON array of issues.`);
  }
  return issues.map((issue, index) => {
    const at = `${where}: issue ${index + 1}`;
    if (typeof issue !== "object" || issue === null) {
      throw new Error(`${at}: expected an object.`);
    }
    const { number, title, body, labels, state, createdAt, closedAt } = issue as Record<string, unknown>;
    const created = new Date(expectField(createdAt, "string", "createdAt", at));
    if (Number.isNaN(created.getTime())) {
      throw new Error(`${at}: "createdAt" was not a date: ${JSON.stringify(createdAt)}`);
    }
    const reviewBody = expectField(body, "string", "body", at);
    const app = reviewApp(reviewBody);
    const ticket: Ticket = {
      repo,
      number: expectIssueNumber(number, "number", at),
      title: expectField(title, "string", "title", at),
      ...labelDerivedTicketFields(reviewBody, parseLabels(labels, at)),
    };
    switch (expectField(state, "string", "state", at)) {
      case "OPEN":
        return { ticket, createdAt: created, ...(app !== undefined && { app }) };
      case "CLOSED": {
        const closed = new Date(expectField(closedAt, "string", "closedAt", at));
        if (Number.isNaN(closed.getTime())) {
          throw new Error(`${at}: "closedAt" was not a date: ${JSON.stringify(closedAt)}`);
        }
        return { ticket, createdAt: created, closedAt: closed, ...(app !== undefined && { app }) };
      }
      default:
        throw new Error(`${at}: "state" was neither "OPEN" nor "CLOSED": ${JSON.stringify(state)}`);
    }
  });
}

/**
 * `gh api .../sub_issues --paginate --jq '.[] | {...}'`: newline-delimited
 * JSON, one `{ number, title, body, state, labels, repository_url }` per
 * sub-issue of `parent` — open or closed alike, per `CONTEXT.md`'s "Spec
 * review sweep" — across every page `--paginate` reads, so a supertask with
 * more sub-issues than fit on one page is read whole.
 */
function subIssuesIn(stdout: string, parent: Ticket): SubIssue[] {
  const where = `gh api repos/${parent.repo}/issues/${parent.number}/sub_issues --paginate`;
  const lines = stdout.split("\n").filter((line) => line.trim().length > 0);

  return lines.map((line, index) => {
    const at = `${where}: sub-issue ${index + 1}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      throw new Error(`${at}: did not return JSON: ${errorMessage(error)}`);
    }
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`${at}: expected an object.`);
    }
    const { number, title, body, state, labels, repository_url: repositoryUrl } =
      raw as Record<string, unknown>;
    const issue: RawSubIssue = {
      number: expectIssueNumber(number, "number", at),
      title: expectField(title, "string", "title", at),
      body: expectField(body, "string", "body", at),
      state: expectField(state, "string", "state", at),
      labels: parseLabelNames(labels, at),
      repositoryUrl: expectField(repositoryUrl, "string", "repository_url", at),
    };
    const repo = repoInUrl(issue.repositoryUrl, at);
    return {
      ticket: {
        // `parent.repo` is kept where it names the same repo, so a same-repo
        // sub-issue's repo is unchanged even where the configured slug and
        // `repository_url`'s canonical casing differ.
        repo: sameRepo(repo, parent.repo) ? parent.repo : repo,
        number: issue.number,
        title: issue.title,
        ...labelDerivedTicketFields(issue.body, issue.labels),
      },
      closed: subIssueClosed(issue.state, at),
    };
  });
}

/**
 * `state`, as the REST API answers it for a sub-issue: `"open"` or
 * `"closed"`, lowercase unlike `isClosed`'s GraphQL read of the same fact.
 * Thrown on naming the offending value, same as `isClosed`: a state neither
 * open nor closed is not something this can safely default either way.
 */
function subIssueClosed(state: string, at: string): boolean {
  switch (state) {
    case "open":
      return false;
    case "closed":
      return true;
    default:
      throw new Error(
        `${at}: "state" was neither "open" nor "closed": ${JSON.stringify(state)}`,
      );
  }
}

/**
 * `gh api .../timeline --paginate --jq '.[] | select(...) | {...}'`:
 * newline-delimited JSON, one `{ event, label, created_at }` per labeled or
 * unlabeled event on `ticket`'s own timeline, across every page `--paginate`
 * reads — as `subIssuesIn` reads a supertask's sub-issues whole.
 */
function labelTimelineEventsIn(
  stdout: string,
  ticket: Ticket,
): LabelTimelineEvent[] {
  const where = `gh api repos/${ticket.repo}/issues/${ticket.number}/timeline --paginate`;
  const lines = stdout.split("\n").filter((line) => line.trim().length > 0);

  return lines.map((line, index) => {
    const at = `${where}: event ${index + 1}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      throw new Error(`${at}: did not return JSON: ${errorMessage(error)}`);
    }
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`${at}: expected an object.`);
    }
    const { event, label, created_at } = raw as Record<string, unknown>;
    return {
      label: expectField(label, "string", "label", at),
      action: expectLabelAction(expectField(event, "string", "event", at), at),
      at: expectTimestamp(expectField(created_at, "string", "created_at", at), at),
    };
  });
}

/**
 * `event`, as a timeline entry `labelTimelineEventsIn` reads names it:
 * `"labeled"` or `"unlabeled"`. The `--jq` filter already narrows the query
 * to the two, but a tracker that answered with anything else must be refused
 * loudly rather than handed on as one of them.
 */
function expectLabelAction(event: string, at: string): LabelAction {
  switch (event) {
    case "labeled":
    case "unlabeled":
      return event;
    default:
      throw new Error(
        `${at}: "event" was neither "labeled" nor "unlabeled": ${JSON.stringify(event)}`,
      );
  }
}

/** `created_at`, as the timestamp a timeline entry names it: a parseable date. */
function expectTimestamp(value: string, at: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${at}: "created_at" was not a valid timestamp: ${JSON.stringify(value)}`);
  }
  return parsed;
}

/**
 * One issue as `gh issue list --json number,title,body,blockedBy,parent,labels`
 * reports it, with each label reduced to its name.
 */
interface RawIssue {
  number: IssueNumber;
  title: string;
  body: string;
  blockedBy: RawBlocker[];
  parent: RawLinkedIssue | null;
  labels: string[];
}

/**
 * Another issue one is linked to — its parent, or one blocking it — as `gh`
 * reports it: `{ id, number, state, title, url }`, of which the number and
 * the URL naming its repo are kept.
 */
interface RawLinkedIssue {
  number: IssueNumber;
  url: string;
}

/** One issue blocking another, as `blockedBy.nodes` reports it. */
interface RawBlocker extends RawLinkedIssue {
  state: string;
  /** Absent from a payload that omits it, which reads as not a release ticket. */
  title?: string;
}

/**
 * An open issue as `gh issue list` reports it, with the account that opened it
 * (`null` for one GitHub no longer has).
 */
interface AuthoredIssue {
  issue: RawIssue;
  author: Login | null;
}

/**
 * `gh --json number,title,body,blockedBy,parent,labels,author`: a JSON array of
 * `{ number, title, body, blockedBy, parent, labels, author }`.
 */
function parseIssues(stdout: string, repo: RepoSlug): AuthoredIssue[] {
  const where = `gh issue list --repo ${repo}`;
  return parseIssueList(parseJson(stdout, where), where, (fields) => parseLogin(fields["author"])).map(
    ({ issue, extra: author }) => ({ issue, author }),
  );
}

/**
 * One read of an issue's body edits (`userContentEdits`), its title changes
 * (`RenamedTitleEvent` on the timeline, which `userContentEdits` does not
 * record) and its label events, as GraphQL reports them; the REST timeline
 * carries no edits.
 */
const EDIT_HISTORY_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      userContentEdits(first: 100) { nodes { createdAt editor { login } } }
      timelineItems(itemTypes: [LABELED_EVENT], last: 100) {
        nodes { ... on LabeledEvent { createdAt label { name } } }
      }
      renames: timelineItems(itemTypes: [RENAMED_TITLE_EVENT], last: 100) {
        nodes { ... on RenamedTitleEvent { createdAt actor { login } } }
      }
    }
  }
}`;

const soleEditorByRepo = new Map<RepoSlug, Promise<boolean>>();

/**
 * Whether no account but the developer can edit in `repo`: its collaborators
 * are the developer alone. Read once per repo and kept; a repo whose
 * collaborators cannot be read is taken to have other editors.
 */
function onlyDeveloperCanEdit(repo: RepoSlug): Promise<boolean> {
  let known = soleEditorByRepo.get(repo);
  if (known === undefined) {
    known = execFileAsync("gh", ["api", `repos/${repo}/collaborators`, "--paginate", "--jq", ".[].login"]).then(
      ({ stdout }) =>
        stdout
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .every((account) => isRepoOwner(repo, account.trim())),
      () => false,
    );
    soleEditorByRepo.set(repo, known);
  }
  return known;
}

/** The instant `ready-for-agent` was last applied and every title and body edit, from `EDIT_HISTORY_QUERY`'s answer. */
function editHistoryIn(
  stdout: string,
  ticket: IssueReference,
): { readyAt: Date | undefined; edits: ContentEdit[] } {
  const where = `gh api graphql (edit history of ${ticketReference(ticket)})`;
  const issue = (
    parseJson(stdout, where) as {
      data?: { repository?: { issue?: Record<string, { nodes?: Record<string, unknown>[] } | undefined> } };
    }
  ).data?.repository?.issue;
  if (issue === undefined || issue === null) {
    throw new Error(`${where}: no such issue.`);
  }
  const edits = [
    ...(issue["userContentEdits"]?.nodes ?? []).map((node) => ({
      by: parseLogin(node["editor"]),
      at: expectTimestamp(expectField(node["createdAt"], "string", "createdAt", where), where),
    })),
    ...(issue["renames"]?.nodes ?? []).map((node) => ({
      by: parseLogin(node["actor"]),
      at: expectTimestamp(expectField(node["createdAt"], "string", "createdAt", where), where),
    })),
  ];
  const readyAt = (issue["timelineItems"]?.nodes ?? [])
    .filter((node) => (node["label"] as { name?: unknown } | undefined)?.name === READY_FOR_AGENT_LABEL)
    .map((node) => expectTimestamp(expectField(node["createdAt"], "string", "createdAt", where), where))
    .sort((a, b) => a.getTime() - b.getTime())
    .at(-1);
  return { readyAt, edits };
}

function parseJson(stdout: string, where: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`${where}: did not return JSON: ${errorMessage(error)}`);
  }
}

/**
 * Each issue of `gh issue list`'s array, with whatever `extraOf` reads of its
 * object in the same pass — the instant it closed, for a listing of closed
 * issues.
 */
function parseIssueList<Extra>(
  issues: unknown,
  where: string,
  extraOf: (fields: Record<string, unknown>, at: string) => Extra,
): { issue: RawIssue; extra: Extra }[] {
  if (!Array.isArray(issues)) {
    throw new Error(`${where}: expected a JSON array of issues.`);
  }

  return issues.map((issue, index) => {
    const at = `${where}: issue ${index + 1}`;
    if (typeof issue !== "object" || issue === null) {
      throw new Error(`${at}: expected an object.`);
    }
    const fields = issue as Record<string, unknown>;
    const { number, title, body, blockedBy, parent, labels } = fields;
    return {
      issue: {
        number: expectIssueNumber(number, "number", at),
        title: expectField(title, "string", "title", at),
        body: expectField(body, "string", "body", at),
        blockedBy: parseBlockedBy(blockedBy, at),
        parent: parseParent(parent, at),
        labels: parseLabels(labels, at),
      },
      extra: extraOf(fields, at),
    };
  });
}

/**
 * One read of `repo`'s closed issues matching `search`, newest first, for the listings that read
 * them: `gh issue list` with the common fields and `moreFields` (a comma-led list), each parsed
 * by `extraOf`. Keeps at most {@link CLOSED_ISSUE_READ_LIMIT}; `truncated` says whether more matched.
 */
async function readClosedIssues<Extra>(
  repo: RepoSlug,
  search: string,
  moreFields: string,
  extraOf: (fields: Record<string, unknown>, at: string) => Extra,
  { keep, fetchLimit = CLOSED_ISSUE_READ_LIMIT }: { keep?: (issue: RawIssue) => boolean; fetchLimit?: number } = {},
): Promise<{ listed: { issue: RawIssue; extra: Extra }[]; truncated: boolean }> {
  const { stdout } = await execFileAsync("gh", [
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "closed",
    "--search",
    search,
    "--limit",
    // One past what is fetched, so exactly that many is told apart from more.
    String(fetchLimit + 1),
    "--json",
    `number,title,body,blockedBy,parent,labels,closedAt${moreFields}`,
  ], { maxBuffer: CLOSED_ISSUE_READ_MAX_BUFFER });
  const where = `gh issue list --repo ${repo}`;
  const fetched = parseIssueList(parseJson(stdout, where), where, extraOf);
  const kept = keep === undefined ? fetched : fetched.filter(({ issue }) => keep(issue));
  return {
    listed: kept.slice(0, CLOSED_ISSUE_READ_LIMIT),
    truncated: kept.length > CLOSED_ISSUE_READ_LIMIT || fetched.length > fetchLimit,
  };
}

/**
 * How many tickets' comments one GraphQL query reads. The Landed read keeps up to
 * {@link CLOSED_ISSUE_READ_LIMIT} tickets, so a project takes a handful of queries rather than one
 * `gh` call per ticket: the board reads every project at once, and that many calls in flight
 * together are slow and drop connections.
 */
const COMMENT_READ_BATCH = 50;

/**
 * How many of each ticket's comments are read, newest last. An announcement is a ticket's latest
 * one, so a ticket with more comments than this loses only its oldest, which the read never wants.
 */
const COMMENTS_PER_TICKET = 100;

/**
 * The comment bodies of each of `numbers`' issues in `repo`, by issue number, oldest first. All or
 * nothing: a query that fails rejects the whole read, as every other read here does. An issue the
 * query cannot find (transferred or deleted since it was listed) reads as having no comments.
 */
async function commentsOfEach(repo: RepoSlug, numbers: number[]): Promise<Map<number, string[]>> {
  const [owner, name] = repo.split("/");
  const read = new Map<number, string[]>();
  for (let start = 0; start < numbers.length; start += COMMENT_READ_BATCH) {
    const batch = numbers.slice(start, start + COMMENT_READ_BATCH);
    const fields = batch
      .map((number) => `i${number}: issue(number: ${number}) { comments(last: ${COMMENTS_PER_TICKET}) { nodes { body } } }`)
      .join(" ");
    const { stdout } = await execFileAsync(
      "gh",
      [
        "api",
        "graphql",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
      ],
      { maxBuffer: CLOSED_ISSUE_READ_MAX_BUFFER },
    );
    const where = `gh api graphql (comments of ${repo}#${batch[0]}…#${batch[batch.length - 1]})`;
    const repository = (parseJson(stdout, where) as { data?: { repository?: Record<string, unknown> } } | null)?.data?.repository;
    if (typeof repository !== "object" || repository === null) {
      throw new Error(`${where}: expected data.repository to be an object.`);
    }
    for (const number of batch) {
      const issue = repository[`i${number}`] as { comments?: { nodes?: unknown } } | null | undefined;
      read.set(number, issue == null ? [] : parseCommentBodies(issue.comments?.nodes, `${where}, #${number}`));
    }
  }
  return read;
}

function parseClosedAt(value: unknown, at: string): Date {
  return parseInstantField(value, "closedAt", at);
}

/** The instant the string field `name` holds, as `gh` reports it. */
function parseInstantField(value: unknown, name: string, at: string): Date {
  const text = expectField(value, "string", name, at);
  const instant = new Date(text);
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`${at}: "${name}" is not a date: ${JSON.stringify(text)}`);
  }
  return instant;
}

/** `parent` as `gh` reports it: the linked issue, or `null` for none. */
function parseParent(value: unknown, at: string): RawLinkedIssue | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "object") {
    throw new Error(`${at}: "parent" must be an object or null.`);
  }
  const { number, url } = value as Record<string, unknown>;
  return {
    number: expectIssueNumber(number, "parent.number", at),
    url: expectField(url, "string", "parent.url", at),
  };
}

/**
 * `labels` as `gh` reports it: `[{ id, name, description, color }]`. Only each
 * label's name is kept, since the name is all a label says to the loop.
 */
function parseLabels(value: unknown, at: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${at}: "labels" must be an array.`);
  }
  return value.map((label) => {
    if (typeof label !== "object" || label === null) {
      throw new Error(`${at}: "labels" must hold objects.`);
    }
    const { name } = label as Record<string, unknown>;
    return expectField(name, "string", "labels.name", at);
  });
}

/**
 * `labels` as `subIssuesIn`'s own `--jq` filter reduces it to: `[name, …]`,
 * already just the names — unlike `parseLabels`, which reads them out of
 * `gh issue list`'s own label objects.
 */
function parseLabelNames(value: unknown, at: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${at}: "labels" must be an array.`);
  }
  return value.map((label, index) =>
    expectField(label, "string", `labels[${index}]`, at),
  );
}

/**
 * `blockedBy` as `gh` reports it: `{ nodes: [{ number, state, url, … }], totalCount }`.
 * Each blocker's number, state and URL are kept: whether it is still open,
 * and which issue in which repo it is.
 */
function parseBlockedBy(value: unknown, at: string): RawBlocker[] {
  if (typeof value !== "object" || value === null) {
    throw new Error(`${at}: "blockedBy" must be an object.`);
  }
  const { nodes } = value as Record<string, unknown>;
  if (!Array.isArray(nodes)) {
    throw new Error(`${at}: "blockedBy.nodes" must be an array.`);
  }
  return nodes.map((node) => {
    if (typeof node !== "object" || node === null) {
      throw new Error(`${at}: "blockedBy.nodes" must hold objects.`);
    }
    const { number, state, title, url } = node as Record<string, unknown>;
    return {
      number: expectIssueNumber(number, "blockedBy.nodes.number", at),
      state: expectField(state, "string", "blockedBy.nodes.state", at),
      ...(typeof title === "string" && { title }),
      url: expectField(url, "string", "blockedBy.nodes.url", at),
    };
  });
}

/**
 * `value`, as the issue number `field` names it at `at`: a positive integer.
 * `gh` itself would never return anything else, but a tracker that did must
 * be refused loudly rather than handed on as a `Ticket`.
 */
function expectIssueNumber(
  value: unknown,
  field: string,
  at: string,
): IssueNumber {
  const number = expectField(value, "number", field, at);
  if (!isIssueNumber(number)) {
    throw new Error(
      `${at}: "${field}" must be a positive integer, got ${number}.`,
    );
  }
  return number;
}

/** The login of a `gh` author object, or `null` for an account GitHub no longer has. */
function parseLogin(author: unknown): Login | null {
  const name = (author as { login?: unknown } | null | undefined)?.login;
  return typeof name === "string" && isLogin(name) ? name : null;
}

/** Each comment `gh` reports on an issue, with its author, oldest first. */
function parseComments(value: unknown, at: string): { author: Login | null; body: string }[] {
  if (!Array.isArray(value)) {
    throw new Error(`${at}: "comments" must be an array.`);
  }
  return value.map((comment, index) => {
    if (typeof comment !== "object" || comment === null) {
      throw new Error(`${at}: comment ${index + 1} must be an object.`);
    }
    const fields = comment as Record<string, unknown>;
    return {
      author: parseLogin(fields.author),
      body: expectField(fields.body, "string", "comments.body", at),
    };
  });
}

/** The bodies of the comments `gh` reports on an issue, oldest first. */
function parseCommentBodies(value: unknown, at: string): string[] {
  return parseComments(value, at).map(({ body }) => body);
}
