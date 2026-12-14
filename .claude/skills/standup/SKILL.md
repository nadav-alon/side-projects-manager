---
name: standup
description: Report what every registered side project is waiting on the developer for, then rapid-fire the decisions and apply the answers to the tracker. Use when the developer asks for status, what's waiting, what's blocked, or to rapid-fire their stuff.
model: sonnet
---

Two phases: a **standup** report, then **rapid fire** through what only the developer can decide. Run from the manager home, where `registry.json`, `journal.json` and `trigger.log` live. `trigger.log` rotates into `trigger.log.1`, `.2`, … up to `scripts/self-update.sh`'s `keep`, `.1` newest. The labels are `docs/agents/triage-labels.md`'s; the terms (turbo, turboable, hand back) are `CONTEXT.md`'s.

## 1. Gather

Run `npm run standup` and read the JSON on stdout: one entry per unpaused repo in `registry.json`. An entry is either `{repo, error}`, a project whose read failed (report the error as that project's item and go on), or:

- `waiting`: the open pull requests (`draft`, `merge`, `labels`), `issuesByLabel` (the open issues carrying each triage label; every ticket listed here or below carries `author`, the account that opened it, `null` for one GitHub no longer has, and `byDeveloper`, whether that account is the developer), `truncated` (more open issues than were read, so say the list is only the newest), `blockedTickets` (`ready-for-agent` tickets with an open blocker), and `unreadyBlockers` (the open issues in that repo that block another open issue without being `ready-for-agent`, each with its `labels` and its own `blockers`).
- `uiChanges`, only for a repo `registry.json` marks `ui: true`, keyed by review kind (`ux-review`, `design-review`). Each is `{outcome: "open-review", review}` (a review of that kind is open: no offer), `{outcome: "recent-review", review, filedAt}` (the newest ticket of that kind, open or closed, was filed less than 7 days ago: no offer, here or in rapid fire) or `{outcome: "changes", base, files, pin?, tooBig}`: `base` is the commit the changes are counted from, `files` the UI files (`.tsx`, `.css`, `.html`) changed since, each `{path, status?, previous?, additions?, deletions?}` and no patch, `pin` the household-ui pin change `{from, to}` (a tag, or `null` where the pin was added or removed; absent where it is unchanged), and `tooBig` set when the compare was cut off (offer the review anyway, naming the cut-off; the command names no file). An empty `files` with no `pin` is no change. The `design-review` kind may instead be `{outcome: "same-as", kind: "ux-review"}`: both kinds were `changes` from one `base`, so it reads the named kind's `base`, `files`, `pin` and `tooBig`, yet stays its own offer with its own summary. A repo whose `registry.json` entry lists `apps` has `uiChangesByApp` instead: the same pair of kinds per app name, each app its own series (its own open review, 7-day gap and `base`, and only the UI files under `apps/<name>/` and `ui/`). The output is one line of compact JSON.

The command does not do the following; these stay steps of this skill:

- The **Blocked** bucket's chains: start from `blockedTickets`, which already gives each `ready-for-agent` ticket with its open blockers, and keep only the tickets the last `Passed over` line of `trigger.log` names (straight after a rotation the line may be only in a rotated file, so when the live log has none open the rotated files newest first and stop at the first that has one). Chain them by looking each blocker up in `blockedTickets` and `unreadyBlockers`: the chain ends at a blocker found in neither (the free link), or in `unreadyBlockers` with no `blockers` (also the free link, named with its labels, e.g. `needs-grilling`); any other blocker in `unreadyBlockers` is named with its labels and followed through its `blockers`; use `gh` only for a blocker outside the read (another repo, or beyond `truncated`).

- The household-ui bump. Per kind, read the kind's `pin`: its `{from, to}` tags. No `pin` means the pin did not change. A `pin`, whatever the release, a semver patch included, counts as a UI change for this kind, since the kit's theme and components restyle the app without touching a UI file. Note the old and new tag; a pin added or removed counts the same, naming the tag it has on one side only.

Read patches only for a kind whose outcome is `changes`, and only then: the command prints no UI file's patch, only the manifest's, so the output stays small. Fetch them from that kind's `base`, paging through the compare:

  ```sh
  gh api -X GET "repos/O/R/compare/<base>...<default>" -f per_page=100 -f page=N --jq '.files[] | select(.filename | test("\\.(tsx|css|html)$")) | {filename,patch}'
  ```

  Fetch each kind's own `base` separately, since two kinds can differ; when they share a `base`, one fetch serves both. Summarise which screens changed, one summary per kind from that kind's own `files`, so the design offer never reuses the UX offer's. When the project holds several apps (`uiChangesByApp`; the root `package.json`'s `ux` script takes `--app <name>`), each app is its own series: read each app's kinds separately and make one offer per app per kind, naming the app. A kit file under `ui/` or a household-ui bump counts toward every app whose series it falls in. A bump with no UI file is summarised from the kit's release notes between the two tags (`gh release list -R nadav-alon/household-ui` finds the tags in range, then `gh release view <tag> -R nadav-alon/household-ui --json body` for each), or reported as a bump with its screens unknown. No UI file and no household-ui pin change means no change to offer a review for.

- Latest `journal.json` records and the `trigger.log` tail (when the live log is too short to show it, open the rotated files newest first until there is enough, and read the joined tail oldest first): what the loop last worked, and whether it is idling on a dry queue.
- The newest loop summary issue in the manager repo: its **Waiting on you** and **Discoveries** sections, and its **Applied without asking** section: what the loop's triage sweep already applied while the developer was away, which is reported again, never applied twice.

Check against what the report will claim: a PR rebased an hour ago may conflict again after a merge since; a blocker may have closed since the log line.

## 2. Status report

Three buckets, each item a link-worthy `repo#n` with the one fact that makes it the developer's:

- **Waiting on you**: ready pull requests, conflicting ones, `ready-for-human`, `needs-triage`, `needs-grilling` (count per repo), open issues carrying no triage label (a group of their own, count per repo; each wants a triage label), questions a discovery left on a ticket, open loop summaries.
- **Blocked**: dependency chains, written as `#6 → #7 → #8`, naming which link is free now.
- **Next**: what the next loop run should pick, and any budget overrun a summary reported.

## 3. Rapid fire

First apply every **forced** item without asking: one whose facts on the tracker leave a single action, so the question would only ever get its `(Rec)` ticked. The forced items are exactly these, and only for tickets the developer opened (`byDeveloper`):

- A `needs-triage` ticket that is one seam (`docs/agents/ticket-scope.md`), has its acceptance criteria written and leaves no question open in its body or comments → `ready-for-agent`, granted `turboable` first on a turbo project, one `npm run grant` per ticket.
- A `needs-triage` ticket whose work only a person can do (hardware, the host, live secrets, a purchase, a release in a paused repo) → `ready-for-human`.
- A blocker a ticket names in its text without the `blocked_by` edge → the edge.
- A duplicate with a clear survivor; a loop summary already read; a ticket whose premise dissolved (see below) → its action.

A ticket whose `byDeveloper` is false is never forced, whatever its facts: a ticket another account opened gets no label, grant, edge or closing unasked. It is a fork, shown with its author named (`repo#n, opened by <author>`) so the developer sees who is asking; a `null` author (an account GitHub no longer has) reads `opened by an account GitHub no longer has`, and is `byDeveloper: false`, so it is never forced either.

Anything else is a **fork** and gets asked: choosing scope or priority, closing or dropping work the ticket still wants, spending money, an answer against an ADR, a UX or design review offer, a point the ticket marks assumed or unconfirmed, and any item where two actions stay live. When unsure, it is a fork.

Then rounds of `AskUserQuestion` through the forks, up to four questions each, ordered by how much each answer unblocks. Every option is a concrete action with the recommended one first, marked `(Rec)`. Covers `needs-triage`, `ready-for-human` that an agent could take, discovery questions, duplicates, and housekeeping (closing read summaries). `needs-grilling` issues get offered to the `grilling` skill instead: they are trees, not one question.

For each `ui: true` project with any UI-file or household-ui pin change since its last UX review, offer a UX review: show the diff of the UI files, the pin's old and new tag when it changed, and your summary of which screens changed, and let the developer decide. Offer a design review the same way, from the diff since its last design review; the two are separate offers, each answered on its own. A question carrying both is `multiSelect` (UX review / design review, none ticked = neither); otherwise ask one question per kind. Only a UI-file change or a household-ui pin change triggers an offer, so a project with neither gets none. Offer no UX review while a `ux-review` ticket is open, and no design review while a `design-review` ticket is open; nor a kind whose outcome is `recent-review`.

Before asking, read the whole issue and verify its premise is still live. A ticket may already record its decision (a `## Decision` section), or the release it waits on may already exist; then the question dissolves into an action and is never asked.

When an answer is "don't understand", re-ask in plain words with the concrete incident behind the issue, not the mechanism.

## 4. Apply

After each round, before the next:

- Record the decision on the issue: `Decision (developer, <date>): …` carrying only the points the developer's answer covered; a forced item's comment is `Decision (standup, <date>): …`, naming the fact that forced it. Everything you filled in yourself (scope, which file first, an edge case) goes under `Still assumed:` in the same comment; a blanket "do the rest" answers none of it.
- An approved UX review or design review is filed as a new issue in that project, naming the screens to walk, and, in a multi-app project, the app as a line `App: <name>` (the app the offer named), in this order: create it labelled `ux-review` or `design-review`; link every implementation ticket already `ready-for-agent` in that project as a blocker with the `blocked_by` call below; on a project `registry.json` marks turbo, grant `turboable` with `npm run grant`, as below (a review ticket needs that condition like any other); only then add `ready-for-agent`, so the ticket is never ready while unblocked.
- A ticket filed because of a spec review, whether from its report or from a decision on it, is created as a sub-issue of the supertask it reviews: `gh issue create --parent <supertask>` (the supertask's number, or its URL when the ticket is filed in another repo), alongside any other edge it gets (a blocker, say). Plain `gh issue create` leaves it no one's sub-issue, and the supertask's sub-issues read all closed while the ticket is still open.
- Relabel `needs-triage` / `ready-for-human` → `ready-for-agent` once the ticket is one seam (`docs/agents/ticket-scope.md`).
- A decision spanning repos splits: a new ticket in the repo that owns the change, and the original narrowed and blocked by it:

  ```sh
  gh api -X POST repos/O/R/issues/N/dependencies/blocked_by -F issue_id=<blocker's REST id>
  ```

- An answer that contradicts an ADR splits off as its own `needs-grilling` ticket, naming the ADR; the rest proceeds.
- Duplicates close as `not planned`, pointing at the survivor.
- Asked to put a chain on turbo: grant every ticket in it `turboable` now, before any of their runs start (a later grant reads as no consent), and only on a project `registry.json` marks turbo. Grant each with `npm run grant -- owner/repo#n`, never a bare `gh issue edit --add-label`, so a grant made inside a run span can still count. A ticket already carrying `turboable` gets no new `labeled` event from a grant, so flag it to the developer rather than assuming the grant counts.

Finish once every item in **Waiting on you** has been asked, applied, or deliberately left with the developer. Re-list the labels across all repos to confirm (`gh issue list` lags an edit by seconds; `gh issue view` per issue does not), then report what moved and what still needs the developer. The report lists the forced items under **Applied without asking**, one line each (`repo#n → action, because fact`), so the developer can overrule any by naming it.
