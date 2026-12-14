# Side Projects Manager

The manager owns a morning loop that moves side projects forward each day by working their
eligible tickets, several at once, and a command that starts new projects. Projects stay
independent: the manager holds the registry and the harness, each project repo holds its own
backlog.

## Language

### The loop

**Morning loop**:
The job that moves side projects forward by working their eligible tickets, several at once.
Referred to as "the loop".
_Avoid_: the daily job, the cron job, the automation

**Invocation**:
One firing of the morning loop, by whichever trigger got there first. Writes exactly one summary.
_Avoid_: run, execution, session

**Iteration**:
One selection, gate check and run. Iterations of one invocation may overlap, up to the concurrency
limit, and the gate is asked before each one starts.
_Avoid_: cycle, pass, turn, loop

**Run**:
One agent execution in the sandbox against a single ticket. Carries a cost and a spend ceiling.
_Avoid_: job, session, execution, task

**Selection**:
Choosing which project and ticket an iteration works: rebase tickets first, then apply-review
tickets, then review tickets, then spec review tickets, then UX review and design review tickets,
then implementations, then explicit priority, then least recently worked. Within the chosen project:
rebase tickets first, then apply-review tickets, then review tickets, then spec review tickets,
then UX review and design review tickets, then ticket priority, then the oldest ticket.
_Avoid_: picking, scheduling, prioritisation

**Selection queue**:
Every non-paused project in the order the loop walks them, each with its verdict and its eligible
tickets in selection order: projects with an eligible ticket first, ranked on their first ticket
only, then the rest in registry order. Not one flat sequence of tickets — the loop re-ranks the
projects once the first ticket is worked. Not a **Dry queue**, which is the case where no project in
it has an eligible ticket.
_Avoid_: backlog (one project's tickets only)

**Board**:
The read-only page `npm run board` serves on localhost: every registered project's **Selection
queue** and its open and recently closed issues, read afresh on each load through the manager's
read adapters. It never writes to GitHub or to the manager's documents. Its verdicts pass over the
tickets **Worked today**, but cannot see which pull requests a live run holds, so a ticket in one may
still show as selectable. Its Queue tab, the default, lists each project in the loop's walk order
with its verdict, its eligible tickets in selection order, then its blocked tickets and supertasks
greyed with the reason; a refresh button re-reads, and the board data is not polled.
Its header also shows the **Usage snapshot**'s 5-hour and weekly meters, which poll `GET /api/usage`
every 60 s while the tab is visible. It serves on port 4646 unless `BOARD_PORT` says otherwise, the
address the loop pane links to. `npm run board`, and the loop pane when it starts the board, run it
under a watcher of its directories, so every pull that changes it restarts it, and an open page reloads onto the new version.
_Avoid_: dashboard

**Landed tab**:
The **Board**'s tab listing the **Announcements** on tickets closed as completed in the last 30 days
across every registered project, newest first and grouped by the local day the ticket closed, a
supertask's entry shown larger. Each project's list is the `landed` field of its board entry, with
`landedTruncated` saying its read was cut off; the tab says so, and the Queue and Board tabs'
`truncated` is not touched by it. Not an invocation that landed something.
_Avoid_: changelog, release notes

**Dry queue**:
No registered project had an eligible ticket. A normal quiet morning, reported explicitly rather
than silently.
_Avoid_: empty queue, no work, nothing found

**Worked today**:
The tickets the loop has worked on the current local calendar day, recorded in the state document
with that day. Selection passes a ticket on this record over until the next local calendar day, even
while it still carries ready-for-agent. A record for any other day reads as nothing worked today.

A ticket counts from the moment it is selected, and is saved before the sandbox starts or, ahead of
the gate, before the hand-back is posted, so a run killed part way, or a process stopped mid-post,
still counts.

A ticket counts against the day only for as long as the loop could not take its eligibility away
itself: a hand-back the tracker refused, or a review, an apply-review, a rebase or a resolved pull
request the loop could not close.

Every other ending comes off the record again the moment its own iteration ends, and a later firing
the same day — one triggered by a developer re-applying ready-for-agent by hand included — may
select it: a hand-back that landed, a close that landed, and, saying nothing about the ticket at
all, an infrastructure failure, a provider failure, a limit refusal or a budget exhaustion — except
a provider failure or a limit refusal that also filed a blocking discovery, which counts as any
other hand-back does (see **Discovery**).

Each entry also names the invocation record that recorded it, by that record's own opened-at instant
and pid; an entry naming none reads as today, same as one written before this existed. An invocation
that dies mid-run leaves its entries on the record for good — nothing ever closes its own iterations
to take them off.

The **invocation lease** means only one invocation runs at a time, so when the next invocation
acquires it, every other invocation record still **in flight** belongs to one that died before it
could close: every entry that names one of those is **freed**, selectable by this invocation, and
named in its **summary** along with the dead invocation it came from. An entry naming an invocation
that closed, one missing from the journal, or this same invocation, stays passed over, as today.
A record stays **in flight** for as long as it has no `closedAt`, so a dead one stays so for good; the
loop pane reads only the journal's latest record as the invocation now running, since a later record
means its invocation already took the lease.
_Avoid_: seen, attempted, cooldown

**Freed**:
A worked-today entry taken off the record because the invocation that recorded it died before it
could close. Selectable again by whichever invocation next acquired the **invocation lease**, and
named in its **summary** along with the dead invocation record it came from.
_Avoid_: released, reclaimed, unblocked

**Stand down**:
What the loop does when the budget gate refuses, when a run already started is cut off, or when the
developer stops an invocation by hand: no further iteration starts, iterations already in progress
are not cancelled and finish on their own, and it says so. A second interrupt from the developer is
not a stand-down: the invocation ends at once, and whatever was in progress is lost.
_Avoid_: abort, bail, skip, fail

**Summary**:
The single issue an invocation writes in the manager repo, covering every attempt, what it cost, and
what now needs the developer. An invocation that landed something always publishes one; a quiet or
broken invocation — a dry queue, a stand-down, an invocation failure, or an invocation where nothing
landed — publishes one only if none has been published yet that local calendar day, recorded in the
state document with that day once the publish succeeds, so a loop firing every 15 minutes still
reports one quiet or broken morning rather than up to ninety-six. An invocation where nothing landed
is one where at least one iteration failed on infrastructure or at the provider, and any others were
limit refusals or hand-backs, none leaving a salvage branch or filing a discovery: it claims the same
day marker a dry queue does, and a different failure later on an announced day stays silent until the
next. "Landed something" excludes a run the provider limit refused, alongside a ticket handed back
ahead of the gate: neither ran, so an invocation whose iterations were only those, however many, is a
stand-down like any other — unless one of those limit refusals left a branch in the project
checkout, kept because git refused to delete it or salvaged on purpose, or filed a discovery, in
which case the invocation still always publishes. An invocation that finds the manager home's
self-update pull or sandbox image rebuild failing, a streak not yet announced, also always publishes, naming git's reason
under Waiting on you; the summary that carries it marks the streak announced. A hand-back beside an infrastructure or provider
failure is part of an invocation where nothing landed, so it publishes only once a day, as it does
beside a stand-down; a hand-back on its own always publishes. The title carries the local time to the
minute beside the date, since more than one summary can land on one day. A summary the invocation
composed but could not publish is a summary failure instead. Published where anyone who can read the
manager repo can read it, so it says of a private project, as the repo host reports its visibility,
only what is already public: ticket and pull request numbers and outcomes, with no title, branch
name or error text — a project whose visibility the host will not say is treated as private. For
every project, a host path or raw error output is replaced by a pointer to the local journal. The
kept summary is not redacted: see Kept summary.
_Avoid_: report, digest, changelog

**Summary failure**:
Why a composed summary could not be published, and the body it had already composed, carried on the
invocation report as its own field rather than only as prose in the report's message. Named in the
invocation record along with where the kept summary landed, so what would otherwise be lost to the
publish failure is still readable and accounted for.
_Avoid_: publish failure, error

**Kept summary**:
The composed text of a summary failure, written into the manager home as its own plain text file,
named for the local day and time the invocation started, and gitignored like `trigger.log` rather
than committed. Unlike the published summary it is complete: private projects' titles, branches and
error text, and host paths, stay in it, since it is only ever read on the host.
Absent from the invocation record when that write itself also failed — the reason the publish failed
is still worth recording even then.
_Avoid_: failed summary, backup

**Needs attention**:
Whether the morning is one the developer has to look at, carried on the invocation report: true for
an invocation that never finished, for an iteration that was an **infrastructure failure**, or for a
summary failure. Decides the exit code of an invocation that reported; one that fails before
reaching a report already exits non-zero on its own account. An agent that merely gave up is not
this: the hand-back is the failure policy working, not the setup breaking. A summary failure is,
even though nothing about the setup broke to cause it — the developer still has to go retrieve the
kept summary by hand.
_Avoid_: broken, alert

### Triggers

**Trigger**:
Whatever calls `morningLoop`: the schedule, a manual `npm run morning-run`, or any future
cloud trigger. Carries no logic of its own beyond deciding whether to call — the loop itself never
knows which one called it.
_Avoid_: caller (when trigger is meant), cron job, entry point

**Logon guard**:
A trigger that once fired on every new interactive shell, dropped once the cron schedule made it
redundant: cron starts with the machine, so nothing a shell launch would catch is missed anymore.
`scripts/install-triggers.sh` no longer installs one, only strips one left behind by an older
install, and the status command still checks for it — an rc block an upgrade hasn't cleared yet is
still armed and still firing.
_Avoid_: startup hook, login script

**Invocation lease**:
What stops two invocations overlapping, however long one runs: a file under the manager home,
created exclusively and holding the holder's pid. Acquired before the loop is invoked and released
once it ends, including when it throws, so a firing that cannot acquire it does nothing and says an
invocation is already running. A lease whose holder's pid is no longer alive is stale and is taken
over by whichever firing next asks, so a process killed mid-run does not stop the loop for good; PID
reuse after a reboot is accepted as negligible.
_Avoid_: mutex, semaphore, debounce, once-per-day lock

**Halt**:
A developer's standing "do nothing" for every trigger, engaged by `halt` and cleared by `resume`:
a firing while halted starts nothing, takes no invocation lease, and claims no day, saying so in
one line instead. Checked ahead of the invocation lease, by whatever calls `morningLoop` — the loop
itself never sees it, exactly like the lease. Distinct from pausing every project, which leaves the
loop free to run and report a dry queue: pausing is an intent about one project, a halt is an
operational statement about every trigger on this machine. Kept in a file of its own under the
manager home rather than the registry or the state document, so it survives
`scripts/install-triggers.sh` being re-run and a reboot without the developer's intent passing
through either. See ADR 0008.
_Avoid_: pause (the projects are paused; the loop is halted), disable, kill switch

### Projects

**Project**:
A side project the developer owns: one GitHub repo, carrying its own backlog and its own agent
instructions.
_Avoid_: repo (when the project is meant), app, package

**Developer** (as an author):
The account that owns a project's repo: the `owner` of its repo slug, compared with a comment's
or a ticket's author login as the repo host reports it. Never read from a comment's text, so a comment that says
`Decision (developer, …)` counts only when that account wrote it, and no login is hard-coded.
_Avoid_: user, maintainer

**Repo slug**:
How a project is named everywhere, as `owner/repo`.
_Avoid_: repo name, full name, project id, url

**Registry**:
The hand-edited document of developer intent: which projects exist, which are paused, which are
turbo, which has explicit priority. `registry.json` in the manager home.
_Avoid_: config, settings, projects file

**Review series**:
One run of UX review or design review tickets, whose last closed review sets the base the next
one counts UI changes from, whose open review blocks another, and whose latest filing starts a
7-day gap. A single-app project has one series per kind. A monorepo project's registry entry lists
its `apps`, and each app has a series of its own per kind: a review names its app on an
`App: <name>` line, and an app's review closing does not move another app's base. A review
naming no app counts for no app's series. The household-ui pin change is the repo's, offered with
every app's changes.
_Avoid_: review cycle, review stream

**State**:
The machine-written document alongside the registry: when each project was last worked, what past
runs cost, and which tickets were worked today. Separate from the registry because it has a
different author and a different change rate. `state.json` in the manager home.
_Avoid_: cache, database, history file

**Paused**:
Registered but never considered.
_Avoid_: disabled, archived, muted

**Turbo**:
Standing consent, carried by a project in the registry, to apply a review without the developer
asking for it each time: for a project registered turbo, the manager posts `/apply-review` itself
once a review ticket closes with a finding on it, in place of the developer typing it on the pull
request. A clean review's ticket (see **Clean review**) closes too, but gets no such comment,
turbo or not — there is nothing on it to apply. Absent means off, so a registry that never mentions
it reads as it always did. Says nothing about who reviews or
what a review finds — only about when the developer's yes is given, per pull request or once. See
ADR 0006. The same consent covers rebasing: for a turbo project, the conflict sweep posts `/rebase`
on a conflicting pull request, in place of the developer typing it. See ADR 0007. Says nothing about
merging a ticket's pull request: that needs a further, per-ticket consent — see Turboable. The one
pull request turbo does merge is the project's own uniform sync pull request: see **Uniform sync
sweep**, ADR 0011.
_Avoid_: auto mode, fast mode, autopilot, unattended

**Priority**:
The explicit rank a project may carry in the registry, overriding least-recently-worked ordering. A
whole number from 1 upwards, smaller worked first; a project without one sorts after every project
with one. Always a project's; the rank a ticket carries is ticket priority.
_Avoid_: rank, weight, importance, order

**Never worked**:
What a project looks like before its first run: no entry in the state document. Not an error, and
indistinguishable from a project registered this morning.
_Avoid_: unworked, new, cold

**Provider usage**:
The share of a provider limit used so far, as the provider itself reports it (`used_percentage`), as
opposed to the ledger's weighted tokens.
_Avoid_: quota %, usage limit

**Usage snapshot**:
The newest provider usage observed for each window, with its reset and the time it was observed;
`usage.json` in the manager home.

**Manager home**:
The manager's own checkout, holding the committed registry; the gitignored state document and
journal, which the loop writes; the gitignored budget document; the gitignored usage snapshot; the
gitignored recorded discoveries; a gitignored `transcripts/` directory of session transcripts; and a
gitignored `discoveries/` directory the runs write theirs to. Distinct from the managed location,
which is where projects are cloned to.
_Avoid_: config directory, data directory, root

**Managed location**:
The predictable place the manager clones projects to. Clones the developer already has elsewhere are
never touched.
_Avoid_: workspace, checkout directory

**Scaffold**:
Installing the harness into a project checkout: the uniform files copied verbatim, the project's
agent instructions generated fresh for it, and its **Project standards** seeded once.
_Avoid_: bootstrap, template, generate (only part of it is generated)

**Proposal**:
Scaffolding a project that predates the manager, put somewhere the developer has to say yes to: a
branch and a draft pull request, never the branch their checkout was on. The project is registered
paused until it merges, because a project whose conventions are still unmerged would be worked
without them.
_Avoid_: PR (say pull request), suggestion, patch

**Uniform files**:
The part of the harness every project gets byte for byte, so that improving a convention improves it
everywhere from one source. A run whose own diff touches one never gets a **Handover**: the change
would otherwise become a copy living in just that one project, silently drifting from the source it
was copied from. An apply-review or rebase run's own push is checked the same way, since it never
goes through a Handover for that check to catch first: a push that touches one is forced back on the
repo host instead. Drift the other way — a project's own copy falling behind the manager's after a
convention changes — is what the **Uniform sync sweep** catches instead.
_Avoid_: shared files, common files, boilerplate

**Uniform sync sweep**:
Once per invocation, ahead of the first iteration, every non-paused, non-manager registered project
is cloned and asked to bring its **Uniform files** back in step with the manager's own; a project
found already in step is left untouched. One whose copy had drifted gets the fix proposed as a pull
request, the same way scaffolding a project that predates the manager is — never pushed straight to
the project's own branch. A checkout already carrying an uncommitted edit to one of the **Uniform
files** is refused rather than synced, so the developer's own edit is never overwritten. A clone or a
push the repo host refuses, or a checkout refused this way, is carried into the summary rather than
failing the invocation. For a turbo project the sweep goes one step further and merges the pull
request it proposed, in the same sweep, once its checks read green and its diff touches only
**Uniform files**, each byte for byte the manager's own, and each one's latest change on the manager's
default branch reached it through a merge carrying a `Grant-Record:` trailer or a commit by the
developer directly; otherwise it labels the pull request
`ready-for-human`, or — when the manager's copy has moved on since — leaves it for the next sweep to
propose again. A sync pull request labelled `ready-for-human` is left alone and named in the
summary each run. See ADR 0011.
_Avoid_: uniform sync, sync sweep

**Package bump sweep**:
Once per invocation, ahead of the first iteration, every non-paused registered project that has
published a release is compared with every other non-paused registered project's `package.json`.
A project pinning it as `github:<owner>/<package>#v…` at an earlier tag gets a bump ticket asking to
move to the latest release and fix what the bump breaks, born ready-for-agent and turboable. A
project already on the release, or not pinning the package, gets none, and one whose pin reaches
the release while its bump ticket is open has that ticket closed as completed, with a comment
naming the pin and the release, and the closure listed in the summary. While a project's bump ticket
for a package is open, a later release retitles and rewrites it rather than opening a second. A read
or a write the host or tracker refuses is carried into the summary rather than failing the
invocation.
_Avoid_: dependency bump, release sweep

**Ux-script sweep**:
Once per invocation, ahead of selection, every non-paused registered project with `ui: true` whose
default branch's `package.json` has no `ux` script is given one ticket asking for it — a UX review
(`ux-review`, `design-review`) stops at once without the script. Filed ready-for-agent, turboable,
`enhancement` and `size:M`, with a fixed title; while a ticket with that title is open, none is
filed again (a closed one does not count, and a hand-filed ticket under another title is not seen),
and none is filed when the open issues read was truncated. A
refused read or write is warned about rather than failing the invocation.
_Avoid_: ux script ticket sweep

**Agent instructions**:
The per-project part of the harness: one file per project, generated for that project, saying what
the project is and pointing at its own uniform files and at its own **Project standards**. Never
copied from another repo.
_Avoid_: prompt, system prompt, rules file

**Project standards**:
One file per project at `docs/project-standards.md`, required. Written once by the **Scaffold** — a
stub, or a named preset — and the project's from then on, never synced. Binds implementation and
review runs alike. Adds to the uniform rules, and may contradict one only by naming its heading and
giving the reason, inline; an unmarked contradiction loses to the uniform rule, and the review
reports it as a finding against the project file. It may also say what a reviewer does with a class
of finding, such as filing it as a discovery. A run edits it, any part of it, only when its ticket
asks; one that needs a rule changed stops and hands the ticket back with a correction discovery, and
an unasked edit is a review finding. That covers the one file, not the documents it links to.
See ADR 0013.
_Avoid_: house rules, style guide

**Grilling**:
An interactive session that turns a conversation with the developer into tickets in a project's
tracker, and into the vocabulary the project uses to talk about itself. Interactive by design: what
comes out of it is what the mornings after it build. The new-project command opens a project's first
one; it is not the only one a project gets, and later grillings are where more of its work comes
from.
_Avoid_: interview, kickoff, brainstorm, planning session

**Recap**:
The one line the new-project command prints when it finishes: where the checkout landed, whether the
registry now knows the project, where its harness got to, and whether the grilling opened.
Not a **Summary**: that is the loop's own report of an invocation, not one command's.
_Avoid_: summary, report, digest, changelog

### Work

**Ticket**:
An issue in a project's own repo that the loop may work on.
_Avoid_: task, story, card, work item

**ready-for-agent**:
The triage label that makes a ticket eligible. Always written in full, as the tracker spells it —
never shortened to "ready".
_Avoid_: ready, agent-ready, afk-ready

**Eligible**:
Carrying the ready-for-agent label. The only tickets the loop may select — and not one whose title or
body was last edited by an account other than the developer after the label was applied: selection
hands it back, with a comment naming the edit. The developer relabelling it, after reading the edit,
makes it eligible again. Whether the developer is the only account that can edit is read once per
repo, not per ticket; a ticket the developer opened where nobody else can edit needs no edit history
read, and one opened by anyone else always does.
_Avoid_: available, valid, approved

**Model label**:
The label a ticket may carry, as `model:<name>`, naming the model its run uses. Set by the developer
like any triage label, and read afresh each morning, so changing it changes the next run. The name
is passed through, never ranked or interpreted by the loop. Wins over the model defaults.
_Avoid_: model tag, model override, tier

**Model defaults**:
The hand-edited document naming the model each kind of ticket runs on when it carries no model
label, one entry per kind and the same for every project. `models.json` in the manager home. An
entry is a bare model name, or an object with a `model` and an optional `effort` (`low`, `medium`,
`high`, `xhigh` or `max`). A kind it leaves out runs on the model the sandbox image is pinned to.
_Avoid_: model config, model settings, tiers

**Effort level**:
The CLI's `--effort` reasoning level a run uses: one of `low`, `medium`, `high`, `xhigh` or `max`.
Named beside a kind's model in the model defaults. Never a size or a cost: see Size label.
_Avoid_: reasoning setting

**Size label**:
The label a ticket may carry, as `size:<size>`, saying how much of the budget its run is expected to
spend: one of S, M, L or XL, each worth the tokens the budget document gives it. What sets the
ticket's run estimate; a ticket without one counts as the size the budget document names for unsized
tickets. A pull request ticket never inherits its parent's size, and its run estimate comes from its
kind instead, or from the unsized size where the budget document gives its kind no figure.
Recommended by triage when a ticket is made ready-for-agent. A ticket carrying two sizes counts as
the larger. Says nothing about the ticket's model: a ticket expected to run on a costlier model is
sized larger.
_Avoid_: estimate label, cost label, points, effort (see Effort level)

**ready-for-human**:
The triage label a ticket carries once the loop has stopped working on it. Also the label a
turboable ticket's pull request carries when the manager's one merge pass finds it not mergeable or
not green — see Turboable; there it stops the manager rather than the loop, and moves nothing off
ready-for-agent, since a pull request has no triage state of its own.
Always written in full, as the tracker spells it.
_Avoid_: needs-human, manual, blocked (a blocked ticket is something else)

**Hand back**:
What the loop does with a ticket whose run gave up, finished, or filed a blocking discovery, or
whose model it cannot use — a model refusal, or model labels that name no one usable model — or
whose size label names no size the budget document knows, or whose title or body another account
edited after it was labelled ready-for-agent, or, for a rebase ticket, whose pull
request the repo host never settles as conflicting or not: a comment saying what happened, and a
move from ready-for-agent to ready-for-human. Also the whole of the no-retry rule, since a ticket
without ready-for-agent is not eligible the next morning. Only those: a run that was an
infrastructure failure, a provider failure, or that the provider limit refused, says nothing about
the ticket, so the ticket is left exactly as it was — unless it also filed a blocking discovery,
which hands it back all the same (see **Discovery**), except that a prerequisite which only opened a
discovered ticket for an implementation ticket's own run leaves it `ready-for-agent`, not handed
back. Checked against the tracker first: a ticket already closed — by an overlapping run that
finished it first, most commonly — is left exactly as it is, no comment and no label touched, and
the summary does not list it as waiting on the developer.
_Avoid_: return, bounce, escalate, reassign

**Gave up**:
A run whose agent ran and stopped short — it said it could not, left the tests red, for a review,
posted neither a review nor a finding to the pull request — a clean review, with a review posted and
no finding on it, counts as finishing, not this — or, for an apply-review run, left a thread on its
pull request unanswered or had its push rejected because the pull request's branch moved on the repo
host, or, for a rebase run, could not resolve a conflict green. The ticket is the problem: a branch
that moved since the review is one the review no longer describes, and whether to ask again is the
developer's call, so it is handed back rather than left eligible as an infrastructure failure would
be.
_Avoid_: crashed, errored, failed (say which of the two)

**Discovery**:
Something a run learned about its ticket that the developer has to act on. One of four kinds, and the
kind decides whether it is blocking: a correction (the ticket is wrong) and a prerequisite (the work
needs something nobody ticketed) are blocking; a clarification (the ticket is ambiguous, and how the
agent read it) and a suggestion (work worth doing that the ticket does not cover, by changing behavior
or removing a real hazard — a future bug, a doc false enough to mislead) are advisory. A prerequisite
naming an issue that is already ticketed and still open is the one exception, routed as below: the run
it was filed against still stops exactly as any other blocking prerequisite's does — no pull request
opens and its branch is discarded, whatever it committed or would otherwise have finished — but the
target it names is not handed back for it, keeping `ready-for-agent` instead, with only the comment
naming the blocker.

A prerequisite that opened a discovered ticket is a second such exception, for an implementation
ticket's own run with no correction beside it. The run stops the same way, but its own ticket keeps
`ready-for-agent` and its grants, blocked by the discovered ticket with a comment naming it, and is
selected again once that ticket closes. A correction filed too hands it back as any blocking
discovery does, and a pull request or spec review ticket's run keeps handing itself back.

An apply-review ticket's own run reaching the existing-issue exception is not stopped
either — it has no branch or pull request of its own to discard — but the pull request it is
closing out has its own closing reference for the implementation ticket demoted from `Closes #N.`
to `Part of #N.` before it is marked ready, so merging it leaves the implementation ticket open
until the blocker clears, rather than closing it out from under the still-unmet criterion behind
it. Never a **Nit**: touching only names, glossary entries, prose, comments or
wrapping is never a discovery of any kind, whichever kind a run is tempted to file it as. Always about
the ticket, never the diff — what a reviewer says about the diff is a review finding, posted to the pull
request. A blocking discovery stops the run and hands its ticket back, except as above; an advisory
one rides alongside a run that finishes. Stops the run whichever way it was already ending, a
cut-off by the provider included: a limit refusal or a provider failure that also filed one hands
its ticket back instead of leaving it eligible — unless it is the opened-ticket prerequisite above,
which leaves the ticket `ready-for-agent` exactly as it does for a finished run — discarding rather
than salvaging whatever it committed, but the invocation still stands down over it exactly as it
would without the discovery (see **Cut off**). One filed by a pull request ticket's run is about the
implementation ticket it belongs to, and lands there, while the pull request ticket is the one
handed back. One filed by a spec review ticket's run is about the supertask it reviews, and lands
there, while the spec review ticket is the one handed back. Neither is the agent giving up nor the
setup failing: the ticket itself is wrong or incomplete. By kind: a correction or a clarification
becomes a comment on the target; a prerequisite becomes a discovered ticket that blocks it (and, filed by a spec review ticket's run, is also a
sub-issue of the supertask), unless
it named an already-ticketed, still-open issue, in which case it blocks that one directly instead,
with a comment naming it, and opens no ticket; a suggestion becomes a discovered ticket with no
blocking edge (a sub-issue of the supertask, when a spec review ticket's run filed it), but at most the first one a run files is acted on — the rest are dropped and counted, since a
run's own ticket already carries what it found and a pile of unread suggestions helps nobody.
Clarifications carry no such cap. Every run's prompt also lists, by number and title, the open
issues already discovered against its target — those whose body carries "Discovered while working
#N" for it — and tells the agent not to file a suggestion one of them covers; closed ones are not
listed.
_Avoid_: finding, note, observation, feedback

**Nit**:
Something a run notices about the code that touches only names, glossary entries, prose, comments
or wrapping — never a discovery of any kind, whatever the temptation, and never a suggestion (see
**Discovery**), which changes behavior or removes a real hazard instead. One the run's own change
caused is fixed in that same commit, as part of the change; any other is listed in the pull
request body for the review to turn into a finding, rather than filed as a ticket of its own.
_Avoid_: suggestion, minor, cosmetic

**Announcement**:
One or two lines saying what a landed change means for the project's user and why it matters, in
their terms, with no ticket narration. An implementation run on an `enhancement` ticket with no
parent is asked for one, and leaves it out when a user of the project would not notice the change
(refactors, harness work, tests). The loop posts it as a comment on the ticket, opening with the
fixed marker line `📣 Announcement`, when it opens the pull request; the pull request body records
the run's verdict under the same marker — the text, or "none". A ticket that is asked for one is
**announceable** (`Ticket.announceable`, `isAnnounceable`): an `enhancement` ticket with no parent.
A spec review is asked for a required one too, covering the whole supertask: the loop posts it on
the supertask, once, under the same marker, after handing the spec review back. One that cannot
reach the supertask (none given, the supertask not found, the tracker failing) is left as a comment
on the spec review ticket, with the reason, for the developer to post by hand.
_Avoid_: release note, changelog entry

**Announcement sweep**:
A standing pass over every non-paused project, once per invocation, alongside the other sweeps. It
judges every ticket closed as completed since the project's **announcement watermark** that is a
supertask, or **announceable**, and carries no announcement comment — the tickets the developer
closes by hand, and those closed before announcements existed, which no run announced. A ticket
whose closing pull request already records a run's verdict under the marker, the text or "none", is
skipped: that run judged it. A cheap model (haiku, the `AnnouncementJudge`) reads the ticket and
its closing pull request and writes an announcement, or none when a user would not notice the
change; a supertask always gets one. The sweep posts it as a marker comment on the ticket. The
watermark, kept per project in State, is the instant the last sweep started, so each ticket is
judged once; a ticket the judge failed on holds it at that ticket's close time, so it is tried
again. A project with no watermark starts 30 days back, which is the backfill.
_Avoid_: announcement backfill, release note sweep

**Triage sweep**:
A standing pass over every non-paused project, once per invocation, alongside the other sweeps. It
applies the forced items of standup's rapid fire (`.claude/skills/standup/SKILL.md`, §3) to the
project's open `needs-triage` tickets while the developer is away: one seam with its acceptance
criteria written and no question left open → `ready-for-agent`; work only a person can do →
`ready-for-human`; a blocker the ticket names without the `blocked_by` edge → the edge. A cheap
model (haiku, the `TriageJudge`) reads the ticket and its comments and answers one action or a
fork; code applies the action. The judge reads only the **developer's** text: comments by any
other account are left out of what it receives, and a ticket another account opened is never
judged, left untouched. Every other ticket is a fork: it stays `needs-triage`, untouched,
and is not judged again until its `updatedAt` changes, which State records per project; a ticket another
account opened is not a fork and is not recorded. Each
applied item gets a `Decision (standup, <date>)` comment naming the fact that forced it, and is
listed in that invocation's summary under **Applied without asking**. It never closes a ticket and
never grants `turboable` to a needs-triage ticket: a person does (ADR 0009). It also returns to
`ready-for-agent` a handed-back ticket whose recorded correction or clarification a later
`Decision (developer, …)` comment answers, dropping the recorded discovery and granting `turboable`
as standup does on a turbo project. Only a comment authored by the **developer** answers; a
decision-shaped comment from any other account has no effect.
_Avoid_: auto-triage, triage run

**Ready discovery**:
A discovery its filer declares leaves no decision to the developer, so it skips triage: a
prerequisite or a suggestion, born `ready-for-agent` and `size:S` instead of `needs-triage`, the
moment its filer marks it `ready` and its body itself reads as an agent brief — current behavior,
desired behavior, acceptance criteria, out of scope. Not a correction or a clarification, neither of
which opens a ticket to skip triage on. Falls back to `needs-triage`, as any other discovery does,
when the body is not an agent brief, or when the run declaring it is itself working a ticket born
from a ready discovery — one hop only, so unreviewed work never chains, the **chain guard**. Still
blocks its target like any other prerequisite, and still counts against the one-suggestion cap like
any other suggestion: `ready` changes only the state and size it is born with.
_Avoid_: trivial, auto-triaged

**Dropped discovery**:
A file under a run's `/discoveries` mount that never became a discovery: not valid JSON, or naming a
kind outside the four. Counted rather than carried, so the caller can report how many there were,
and never fails the run on its own.
_Avoid_: invalid discovery, malformed discovery, discarded discovery

**Recorded discovery**:
A discovery the manager filed, kept in the manager home's gitignored `recorded-discoveries.json` with
the ticket it was filed against (`owner/repo#n`), its kind, its title and when it was filed — so a
discovery whose toast the developer missed is still found locally, not only on GitHub. One per filed
discovery; a discovery the tracker refused was never filed and is not recorded. Kept only while its ticket
waits on the developer — open and carrying `ready-for-human` — and dropped, checked at the start of
each invocation, once the ticket closes or loses that label, or at once by `npm run drop-discovery -- owner/repo#n`,
which drops every recorded discovery on a ticket without touching the ticket.
_Avoid_: discovery log, discovery history

**Infrastructure failure**:
A run that never happened, or whose work never reached the checkout, because the sandbox or the repo
host could not do its part — before the agent started, or after it stopped, such as a branch that
could not be fetched back. The setup is the problem. What an agent that did start spent is still
recorded against its project. Reported apart from an agent that gave up, because the developer's
next move differs: never handed back, the ticket stays eligible, and the summary names it under what
is waiting on the developer. What an implementation agent that did start left is salvaged, wherever
it can still be reached. The invocation carries on.
_Avoid_: outage (a provider failure, if the provider was down), crash, system error

**Discard**:
What becomes of the branch of a run that gave up or filed a blocking discovery: deleted from the
project checkout, never having been pushed. A branch git refuses to delete is kept, and the hand-back
comment says so rather than letting it stop the hand-back.
_Avoid_: clean up, delete

**Salvage**:
What becomes of the work an implementation run left when it was stopped before its agent ended it —
a limit refusal, an infrastructure failure after the agent started, or its own spend ceiling
stopping it: its uncommitted changes committed as they stand, marked as possibly broken, and its
branch kept in the project checkout, never pushed, for the ticket's next run to continue on, as that
run's own branch — except a limit refusal that also filed a blocking discovery, whose branch is
discarded instead (see **Discovery**). Nothing about the ticket changes otherwise. A run that
continues on a salvage and then gives up is discarded, salvage and all. The clone's own settings are not
trusted: a run can write its hooks and any setting naming a program, so before every host-side git
command on the clone its config is cut down to what makes it a repository, its remotes and its
branch tracking, and the command runs with hooks off and the program-naming settings of any other
config neutralised, the fetch-back of its branch included.
_Avoid_: leftover, WIP branch, partial run, resume branch

**Run span**:
When a ticket's own run last started, and when it ended — recorded in the state document, keyed by
the ticket's repo and number, one span per ticket: a ticket run more than once keeps only its latest
run's span, so a salvaged ticket's earlier run isn't covered — a later run replaces its span rather
than adding to it. Durable where **Run in progress** is not: that one is carried on the invocation's
own journal record and cleared the moment the run ends, so nothing survives to say when a finished
run started once its own invocation record has closed, let alone once the day has rolled over.
`endedAt` absent while that run is still going, or if the manager died before it ended — the two are
told apart by the invocation that opened the span, checked against the journal the same way **Worked
today** frees a dead invocation's entries: a span still missing `endedAt` whose opening invocation
is still **in flight** there but is not the invocation now holding the **invocation lease** reads as
ended at its own `startedAt`, not in progress, rather than assumed to be the journal's last-seen one.
What "The manager merges a turboable ticket's pull request" (ADR 0009)'s merge gate
reads a ticket's own implementation run started at, to check a `turboable` label's timeline against
it, and also reads every ticket's span in every project, to check whether a grant falls inside any of
them — see **Turboable**.
_Avoid_: run history, run window

**Backlog**:
One project's eligible tickets.
_Avoid_: queue (the queue spans all projects), todo list

**Ticket priority**:
The rank selection orders an implementation ticket by: one of three levels, smaller worked first; a
ticket without one sorts after every ticket with one, and ties go to the oldest ticket. The smallest
of the ticket's own priority label and the priority label of every open issue in the same project
that reaches it by following, any number of times and in any mix, two steps: from an issue to its
sub-issues, and from a ticket to the tickets blocking it. So a spec's priority label carries into
its sub-issues, and what an urgent ticket waits on is worked as urgently. Never the other way: a
sub-issue lends nothing to the issue it belongs to, nor a blocker to what it blocks. Any open issue
passes it on, whatever its triage label; a closed issue, one in another repo, or one the loop did
not read passes on nothing. Orders tickets within one project only — it never decides which project
an iteration works, and never outranks a pull request ticket. Selection is what works it out, from
what the tracker reports.
_Avoid_: priority (unqualified, which is the project's), inherited priority, effective priority,
urgency, severity, rank

**Priority label**:
The label an issue may carry, as `priority:<level>`, naming one of the three ticket priority levels.
What ticket priority is worked out from; an issue carrying more than one level counts as its
smallest, and a label outside the three is ignored. Carried by any open issue, not only an eligible
one: a spec left ready-for-human still lends it to its sub-issues.
_Avoid_: ticket priority (the rank worked out from the labels), priority tag

**Truncated backlog**:
A project with more open issues than the loop reads in one morning. Every open issue is read, not
only eligible tickets, since ticket priority can reach a ticket through issues that are not
themselves eligible; the newest are the ones read, since a new ticket given a priority label costs
more to miss than an old one. An issue not read neither is selected nor passes on its priority
label. The summary names the project so the developer can thin it. The board's read of recently
closed issues is truncated the same way when more closed in its window than one read keeps; the
board then says its read was "cut off", on the Board and Queue tabs alike.
_Avoid_: overflow, capped backlog, full queue

**Supertask**:
A ticket carrying the supertask label: a container for its work rather than work of its own.
Declared, never inferred from its sub-issue count — the tracker reports whether the label is
present, and selection is what reads it. Still carries ready-for-agent, but is not selected while it
carries the supertask label, and stays a container until the ticket itself is closed: closing every
sub-issue does not make it selectable, unlike a blocked ticket — it opens a spec review as a
sub-issue of its own instead, see "Spec review sweep". Its ticket priority carries into its
sub-issues. A ticket with an open sub-issue that is not a pull request ticket, yet no supertask
label, is a likely missed label — reported by the morning scan, not treated as a supertask itself.
_Avoid_: parent ticket, container ticket, epic, spec ticket, broken-out ticket

**Blocked ticket**:
A ticket the tracker marks as blocked by one or more tickets that are still open: its work builds on
work not yet done. Still carries ready-for-agent, but is not selected while any blocker is open —
the tracker reports the open count, and selection is what reads it. Selectable again once every
blocker has closed, except that a blocker whose title is exactly `Release vX.Y.Z` counts as closed
only once that tag exists on the blocker's repo, since what it blocks pins the tag; a lookup that
fails also counts as not closed, and a blocker with any other title unblocks on close. Its ticket
priority carries into each blocker still open.
_Avoid_: dependent ticket, waiting ticket, stacked ticket

**Implementation ticket**:
A ticket asking for something to be built.
_Avoid_: feature ticket, build ticket

**Draft pull request**:
How a run's work reaches the developer: the branch it committed to, pushed, with a draft pull
request open against the ticket it implemented. The manager opens one and merges it only for a
turboable ticket — see Turboable. It promotes one — marks it ready for review — when an
apply-review ticket on it finishes, or when its review comes back clean (see **Clean review**) —
only on green checks (ADR 0016): no checks at all reads pending (ADR 0017), checks still
running after 3 minutes leave it a draft, recorded in `state.json` for a later sweep to mark ready
once green, or to leave for the developer after 24 hours, and failing checks leave it a draft,
unmarked.
_Avoid_: PR (say pull request), submission, patch

**Ticket gist**:
One sentence saying what an implementation ticket asked for — not what its diff did — written by the
agent that implemented it, and opening the body of the draft pull request its run hands over.
Optional: a run whose agent gave none, or gave more than one line, opens its draft pull request
without one, and is no less finished for it.
_Avoid_: summary (the summary is the invocation's issue), description, synopsis

**Handover**:
What a finished run comes to for the developer: the run itself, and the draft pull request its
commits are waiting in. A run that committed nothing, and one the agent did not finish, are runs
without a handover. A handover that fails part way — the branch would not push, no draft pull
request would open, or its review ticket could not be created — is a failed iteration: the ticket is
handed back naming the branch and any pull request, the branch is kept, and the invocation carries
on. A run whose own diff touches a uniform file (see **Uniform files**) is also without one, whatever
it committed: no pull request is ever opened for it, its branch is left unpushed, and the ticket is
handed back naming the files touched.
_Avoid_: work, result, outcome

**Pull request ticket**:
A review ticket, an apply-review ticket, or a rebase ticket: a sub-issue bound to one pull request —
always a draft for a review or an apply-review ticket, draft or ready for a rebase ticket.
_Avoid_: PR ticket, review sub-issue (unqualified)

**Pull request resolved**:
What a pull request ticket's iteration finds when the repo host already reports its own pull request
merged or closed — checked before anything else the iteration would otherwise do, and before even a
rebase ticket's own mergeability check. The ticket closes with a comment naming which, and no run
starts: its branch is commonly gone with the pull request, so a run started on it would only fail
the same way every morning after. Closed rather than handed back, since coming round again would
find the same pull request in the same state.
_Avoid_: resolved, settled, pull request outcome

**Rebase ticket**:
A sub-issue of an implementation ticket asking for that ticket's pull request, draft or ready, to be
put back on top of its base branch. Opened by a workflow in the project repo when the developer
comments `/rebase` — or, for a turbo project, when the conflict sweep does — born ready-for-agent, and
selected before apply-review tickets; the same workflow labels the pull request `needs-rebase`, so
it reads as not mergeable without the developer having to open the ticket to see why. Finished —
the repo host reporting the pull request neither conflicting nor behind its base — it closes and
takes `needs-rebase` back off the pull request, leaving its draft state alone; removing the label
is the whole signal, since a rebased pull request may still be an unreviewed draft. The run owes
tests green along the way; closing itself turns only on what the repo host reports. A pull request
the repo host already reports neither conflicting nor behind its base when the iteration starts has
nothing to rebase: no run starts, and the ticket closes and the label comes off all the same,
whether or not the pull request ever carried it. One whose own pull request is already merged or
closed closes the ticket the same way, without mergeability ever being asked, but leaves
`needs-rebase` alone: that path only closes the ticket, never touching the label. One whose mergeability the repo host never settles is handed back, with
no run, and the label left on.
On a turbo project, a rebase that leaves green a draft pull request carrying `checks-handed-back`, with no
review or apply-review ticket for it still open under its implementation ticket, also marks it ready for
review and fires the merge gate on it, once, under the Turboable check; any other pull request is left as it was.
_Avoid_: rebase task, merge ticket, conflict ticket, sync ticket, update-branch ticket

**Conflict sweep**:
A pass, before every selection, over the open pull requests of every project that is not paused,
limited to those naming the ticket they close and whose head branch lives in the project's own
repo. A pull request whose head is in another repo (a fork; `crossRepository` in the port, GitHub's
`isCrossRepository`) is left alone: no comment, no label, no rebase ticket, no place in the summary,
and a `needs-rebase` it already carries stays on. Each is asked whether it conflicts with its base
branch, and one the repo host has not settled is re-read twice. A conflicting one is labelled
`needs-rebase`; a clean one has `needs-rebase` taken off, whether a rebase ticket is still open for
it or not; one still unsettled after that is left as it is, for the next sweep, and reported as a
refusal. For a turbo project, a conflicting pull request with no open rebase ticket — whatever that
ticket's labels — also gets `/rebase` posted on it, which opens one; every conflicting pull request
gets its own, with no cap. Catches whatever moved the base branch, most commonly a sibling pull
request merging. Best effort: nothing it is refused blocks selection or fails the invocation, and
the summary reports each label, unlabel and refusal once — except that a pull request whose
mergeability stayed unsettled in one sweep and settled in a later one drops its unsettled refusal
entirely — but each `/rebase` post on its own, since
a pull request can be posted on more than once in one invocation and each post opens its own ticket.
See ADR 0007.
_Avoid_: mergeability sweep, conflict scan, rebase sweep, rebase check, sibling scan

**Review ticket**:
A sub-issue of an implementation ticket asking for that ticket's draft pull request to be reviewed.
Created by the manager, or by a workflow in the project repo when the developer comments `/review` on
the draft pull request, born ready-for-agent, and selected after apply-review tickets but before any
implementation ticket. Once a review has posted — findings confirmed, or a clean review with none —
the ticket closes and its pull request is labelled — see the Reviewed label — and, for a clean
review, marked ready for review too, since there is nothing left on it for the developer to act on. A
refusal of either is reported on the iteration rather than retried, and never reopens the ticket. One
whose own pull request is already merged or closed has nothing left to review: the ticket closes the
same way, with no run and no label.
_Avoid_: review task, review job, QA ticket

**Clean review**:
A review ticket's run that posted a pull request review since it started, carrying no findings —
neither a defect nor a nit. Closed and labelled exactly as a review with findings is, but its pull
request is also marked ready for review, and it posts no `/apply-review`, turbo project or not (see
Turbo) — there is nothing on it for the developer to apply. Told apart from a run that posted
nothing at all — still Gave up — by whether a review landed on the pull request at all, not by
whether it carries a finding. On a turbo project, once the ticket has closed, this is also the other
place — beside an apply-review ticket's own finish — the merge gate ever fires: see **Turboable**.
_Avoid_: empty review, no-findings review, silent review

**Apply-review ticket**:
A sub-issue of an implementation ticket asking for the review on its draft pull request to be acted
on — every open thread applied or declined, commits pushed to that pull request. Opened by a
workflow in the project repo when the developer comments `/apply-review`, born ready-for-agent, and
selected after rebase tickets and before review tickets. Finished — every thread of the developer's answered, as the
repo host reads it — it closes and promotes the pull request, declined threads or not, and the pull
request is labelled — see the Applied-review label; a refusal is reported on the iteration rather
than retried, and never reopens the ticket. A pull request with no open thread of the developer's when the iteration
starts has nothing to apply: no run starts, and the ticket closes, promotes it and labels it all the
same. One whose own pull request is already merged or closed closes the same way, with no run,
nothing marked ready and no label. One whose pull request is red when it finishes gets one
automatic retry for the pull request's whole life: each failing check is posted as a review thread,
the pull request is labelled `apply-review-retried`, and the manager opens one more apply-review
ticket. A developer's `/apply-review` never counts toward that. Red again once the label is on, the
ticket is handed back, not closed, the pull request stays a draft, and it is labelled
`checks-handed-back`, the marker a rebase reads to tell a draft left for red checks from one whose retry
was merely queued (one handed back before the label existed lacks it, and a rebase never promotes it).
The run works only the developer's own threads and lists every other account's as skipped, neither replying to nor resolving them. The loop counts only the developer's threads as unanswered, and the closing comment carries the skipped list.
_Avoid_: apply ticket, fix-review ticket, action ticket

**Spec review ticket**:
A ticket carrying the spec-review label: asks for the whole repo to be reviewed against a named
supertask's body — gaps between its sub-issues, drift from the spec, seams that do not line up —
rather than for one draft pull request to be reviewed. The first ticket kind not bound to a pull
request: `ticketKind` reads the label only where a ticket carries no pull request binding, so a
review, apply-review or rebase ticket's own kind always wins over it. Opened for a supertask by the
spec review sweep, once every one of its sub-issues has closed — see "Spec review sweep" — and, once
opened, selected between a review ticket and an implementation ticket. Its run gets the review
mount, same as a review's: a read-only throwaway clone, credentialled with `GH_REVIEW_TOKEN`, never
fetched back. It reports; it never commits, and a discovery is the one way it opens or comments on
anything of its own, exactly as every other kind's run does — see "Discovery". It ends in hand-back
like every other kind, never a close: its findings are the hand-back comment, and the ticket moves
to ready-for-human — which is what tells it apart from a review, apply-review or rebase ticket's own
success. It takes its estimate from its own size label, like any non-pull-request ticket — `size:L`
suits the scope of a whole-repo review, and is what the sweep itself opens one carrying — and
charges the unsized default where it carries none; its estimate is not a special case in the budget
gate.
_Avoid_: repo review, audit ticket, spec audit, drift check

**UX review ticket**:
A ticket carrying the ux-review label and bound to no pull request: asks for how a project's app
feels to use to be reviewed in a browser. `ticketKind` reads the label only where a ticket carries no
pull request binding and not the spec-review label, so a review, apply-review, rebase or spec review
ticket's own kind always wins over it. Selected between a spec review ticket and an implementation
ticket. Its run gets a writable throwaway clone — the app it drives is built from it — credentialled
with `GH_REVIEW_TOKEN` rather than the developer's own push-capable credential, and never fetched
back; it alone gets Playwright MCP, through `--mcp-config`, and is told to invoke the `ux-review`
skill. It reports; it never commits, and a discovery is the one way it opens or comments on anything
of its own — filed against the ticket itself, since it names no supertask. It ends in filing, not
hand-back: the loop reads each finding of its report (a `### Finding <n>: <title>` heading) and
files it as its own needs-triage ticket in the repo the fix belongs in — the project, or
`household-ui` for a kit finding (in `household` itself, labelled `pkg:ui`, where the review is of
`household`, whose `ui/` holds the kit) — naming the review ticket, then closes the review ticket with a
comment linking every one. A report the loop cannot read a finding from is handed back as a spec
review ticket's is, its report the comment and the ticket moving to ready-for-human. It takes its estimate from its own size label, charges the unsized default where it
carries none, and may carry `turboable`, which standup grants it on a turbo project. Its default model in `models.json` is `fable`.
_Avoid_: usability ticket, UI audit

**Design review ticket**:
A ticket carrying the design-review label and bound to no pull request: asks for how a project's app
looks to be judged against Material 3 in a browser — hierarchy, type roles, spacing and density,
colour roles and tones, elevation and surfaces, component choice, touch targets. `ticketKind` reads
the label only where a ticket carries no pull request binding, and neither the spec-review nor the
ux-review label, so every other kind wins over it. Selected where a UX review ticket is: after a spec
review ticket and before an implementation ticket. Its run is a UX review ticket's — a writable
throwaway clone credentialled with `GH_REVIEW_TOKEN`, never fetched back, Playwright MCP — told to
invoke the `design-review` skill instead, which walks the app through its `ux` script and stops with
a hand-back when the project has none. Each finding names the screen, repro, what is off, the Material 3
rule or value it breaks (or flags a judgement call M3 does not settle), a suggested fix, and the repo
the fix belongs in (a kit finding goes where a UX review ticket's does). It reports; it never commits, and the loop files each finding as a needs-triage
ticket for the developer to triage. It ends as a UX review ticket does — filed, then closed, or
handed back when its report cannot be read — takes its estimate
from its own size label, and may carry `turboable`, which standup grants it on a turbo project. Its default model in `models.json` is `fable`.
_Avoid_: UX review ticket (that judges how the app feels), visual QA ticket

**Spec review sweep**:
A pass, before every selection, over one project's open issues, done alongside the conflict sweep
and reading the same listing: each supertask found there — nested ones included, at every level — is
asked whether it still has an open sub-issue, cheaply and from that same listing alone. One that
does is left alone. One that does not is asked, through a dedicated read, for every sub-issue it has
ever had, open or closed: one that has never had any is left alone too, since there is nothing yet
for a review to be about, and one that already carries a spec review among them, open or closed, is
the guard firing — at most once per supertask, ever, since a live count of open sub-issues alone
would fire again the very next morning the spec review it opened closed. A supertask that clears
both checks gets its spec review opened — unless one is already sitting among the project's open
issues, unlinked: carrying the spec-review label and the exact title this supertask's own spec
review is given, the way one left behind by a tracker write that created the ticket but failed to
link it as a sub-issue would. Found, that one is linked instead, never duplicated; the guard above
cannot see it by itself, since it reads by the sub-issue relation alone and a ticket never linked
carries none. Opened or linked, its body names every sub-issue — a cross-repo one as `owner/repo#N`,
same as a pull request `ticketReference` names elsewhere, so a bare number never resolves against the
spec review's own repo instead — and, for each whose pull request is not merged, that pull request's
own number, named the same `owner/repo#N` way where it was read from the sub-issue's own repo rather
than the supertask's, plus its branch and state — disclosed rather than verified: read at exactly
this instant, through one `gh pr list` per repo — the supertask's own and every other repo a
sub-issue lives in, since a cross-repo sub-issue's own pull request usually lives in that
sub-issue's repo rather than the supertask's — which gives exact branches, exact merged state and
exact issue linkage without a read per sub-issue and without a new failure mode for a sub-issue that
never had a pull request. A sub-issue closed with its pull request merged, or with none at all, is
named but nothing further is said of it — closed reads as intent, not as a gap. The scan that opens
one re-reads its project's open issues once more, so the newly opened spec review is selectable the
same scan rather than only the next; one it links instead needs no re-read, since it was already
sitting, ready-for-agent, in the listing it was found unlinked in — only the link itself was
missing. Best effort, like the conflict sweep: a refusal — from the read, the open or the link
alike — is recorded and the sweep carries on to the next supertask, never stopping the invocation.
_Avoid_: repo review sweep, audit sweep, spec sweep

**Reviewed label**:
The label the manager adds to a draft pull request once its review ticket finishes, so the developer
can see the pull request's progress from the pull request list. Added as a best-effort last step,
after the ticket closes; a refusal never reopens the ticket, and the summary says the label is
missing instead. Only added, never removed.
_Avoid_: review label, QA label

**Applied-review label**:
The label the manager adds to a draft pull request once its apply-review ticket finishes and the
pull request is marked ready, so the developer can see the pull request's progress from the pull
request list. Added as a best-effort last step; a refusal never reopens the ticket, and the summary
says the label is missing instead. A pull request carrying this alongside the reviewed label is
expected, not a conflict: labels are only added, never removed.
_Avoid_: apply-review tag, done label

**Turboable**:
Per-ticket consent, the `turboable` label set by a human on an implementation ticket (or granted
by standup on a `ux-review` or `design-review` ticket it files). The **Package bump sweep** and the
**Ux-script sweep** also open their tickets carrying it. It lets the
manager merge its pull request once its apply-review ticket finishes — whether that ticket followed
from turbo or from the developer typing `/apply-review` by hand. Only on a turbo project (see
**Turbo**); on any other project the label grants nothing: the manager never checks for it there.
Checked three ways, each closing a gap the others leave: against the label's own timeline
— labeled before that ticket's implementation run started, not merely present now — which stops
a run granting its own ticket consent mid-run; the manager also strips `turboable` from every
ticket it opens, so one it opens can never start out carrying it; and against every run span (see
**Run span**) in every project — the granting event must fall inside none of them —
which stops a run on one ticket (posting with the developer's own identity) from labeling a
*different*, not-yet-run ticket `turboable` before that ticket's own run starts, since the timeline
check and stripping alone cannot tell that grant from a human's. Known gap: recording a span is
best-effort, so a run whose write failed leaves no span for this third check to see; since a
ticket run more than once keeps only its latest run's span (see **Run span**), an earlier run's own
grant is no longer covered once that ticket runs again; and a span a crash left open reads as ended
at its own `startedAt` (see **Run span**), so a `turboable` grant that crashed run itself made
between its own start and its death now falls outside its own span too, and counts as consent. A
grant inside a span still counts when a **grant record** matches it (ADR 0012): `{repo, number,
grantedAt}` in `state.json`, written by `npm run grant -- owner/repo#n` alongside the label — which
refuses a project whose `turbo` is off — and out of any run's reach, since the manager home is not
mounted. It matches when `grantedAt` lies within 2 minutes of the `labeled` event the gate found,
is used up once the gate fires, and is pruned on the sweep once its ticket closes; a label clicked
on GitHub inside a span has none, and still declines. On the manager's own repo — whose pull
requests become host code at the next self-update — a grant record is required whatever the
timeline says: the label alone leaves the pull request for the developer, and the summary says the
grant did not count and names `npm run grant`. A merge the gate makes there carries a
`Grant-Record: owner/repo#n` trailer, naming the implementation ticket, in the merge commit's
body, so master's history shows which merges a grant record vouched for once the record is used up.
Once a turboable
ticket's apply-review ticket finishes, or its review comes back clean (see **Clean
review**) — whichever happens, and only the one that does — one pass: the manager merges the pull
request, with a merge commit, and deletes its branch, but only if it is mergeable and green. It never
merges a pull request whose diff touches anything under `.sandbox/`, whoever consented; that one,
and any other that is not mergeable and green, it labels `ready-for-human` and stops — no
re-rebase. Checks that read `pending` are read again, inside the gate, for at most 3 minutes
from the first pending read, so green merges and failing leaves it for the developer. Still pending
after 3 minutes leaves it neither merged nor labelled: the merge is recorded pending in
`state.json`, and read once more at each later iteration, and at the start of the next invocation,
until the checks settle — merged if green and mergeable, `ready-for-human` otherwise, or after 24
hours pending (ADR 0015); a pull request the developer puts back to draft in the meantime drops the merge, unmerged and unlabelled, and the summary names it under Merges settled. A declined thread, open or not, is never asked about. Stacked pull
requests are out of scope until that is specced. When the gate declines a grant — the label came too
late, or fell inside a run span — the summary names its own reason in the review sentence, so the developer knows their grant
did not count, and a grant that fell inside a run span also gets a Waiting-on-you line saying so
and naming `npm run grant` for future tickets; an implementation ticket that never carried `turboable` at all, that the gate could
not find, or that carried no run span reads as ordinary, silent, ready for review, the same as on a
project that isn't turbo, since there is no grant to report. See ADR 0009.
_Avoid_: auto-merge, merge flag, greenlight

**Live-write**:
Per-ticket consent, the `live-write` label set by a human on an implementation ticket, starting its
run with the project's registry `mounts` bound read-write instead of read-only. Granted with
`npm run grant -- owner/repo#n live-write`, and read through the same gate as **Turboable**: the
`labeled` event must come before the run starts and fall inside no run span in any project, unless a
**grant record** for `live-write` — a record vouches only for the label it names — lies within 2
minutes of it. Whole mounts only: every mount of the project is writable, or none is. A consent, not
a default: nothing in `registry.json` makes a mount writable, so its schema is unchanged, and every
run without the grant — including a review, apply-review or rebase of the same ticket — keeps its
mounts read-only. The run's prompt names the writable mounts. The manager never applies it. A grant
whose timeline cannot be read is no grant. Its **grant record** is deliberately not used up when the
run reads it, unlike **Turboable**'s, which a merge gate fires on once: the consent is to the ticket's
runs, so a retry, a resume or a re-queue after hand-back keeps its mounts writable; the record goes
when the sweep finds the ticket closed.
_Avoid_: write mount, rw mount, writable registry

**Project credential**:
The GitHub token a project's own implementation, apply-review and rebase runs carry, in place of the
developer's account-wide `GH_TOKEN`. The registry's `credential` field names it by the variable
that holds it, never by value; the token stays in the manager home's environment, outside any mount.
A project whose entry names none still runs on the account-wide one, and the summary warns once for
it under "Runs not yet scoped". A run whose named variable is unset does not start, rather than fall
back. A review, spec review, ux review or design review never carries it: those keep the review
credential, `GH_REVIEW_TOKEN`.
_Avoid_: project token, scoped token, per-repo token

### Budget

**Budget gate**:
The check made before a run starts that refuses work which would eat into the reserve. Reads the
ledger's windows and adds the runs the state document records inside them, since a run's own log
dies with its container. Then charges a run estimate for the run about to start and for every run
still in progress, whose spend nothing can see until its container exits, so a run starts only if
the reserve would survive it. A refusal the run estimates alone caused, with the windows themselves
still inside what is spendable, is told apart from a window already spent. Referred to as "the
gate".
_Avoid_: throttle, rate limit, quota check

**Weighted token**:
A token counted by the provider's own price ratio to a fresh input token — output at five, a cache
write at 1.25, a cache read at a tenth — rather than at equal weight, since the provider publishes no
weights of its own for what counts against a session or weekly limit. What every figure in the Budget
section is stated in: the two allowances, the run estimate, and what the ledger and a run's own spend
both report.
_Avoid_: raw token, token (unqualified, inside this section)

**Run estimate**:
The weighted tokens the gate charges a run before it starts, in place of the cost nobody can know
until it ends. Comes from the ticket's size label, or from its kind where it is a pull request ticket
and the budget document gives that kind a figure, and is the same whatever model the run uses. Never
revised by what earlier runs cost: the summary sets each run's cost beside its estimate and flags a
run that spent more, and correcting the figure is the developer's.
_Avoid_: projection, forecast, reservation, hold, assumed cost

**Reserve**:
The fraction of a window held back for the developer's own interactive work. Each window has its
own: the weekly reserve keeps the developer a week's worth of room, the 5-hour reserve keeps a
morning from spending the current block whole and locking the developer out until it resets.
_Avoid_: buffer, headroom

**Budget document**:
The hand-edited document of what the mornings may spend: the two allowances, the two reserve
fractions, the tokens each size is worth, the tokens each pull request kind is worth and the size an
unsized ticket counts as, the spend ceiling, the concurrency limit, and any observed reset.
`budget.json` in the manager home, gitignored. Separate from the registry because the new-project
command rewrites that one.
_Avoid_: budget file, limits, quota config

**Allowance**:
The weighted tokens a window is declared to hold. Self-declared: what the provider does report of a
window's own usage. **Provider usage**, which the status line and a **Run**'s stream both report,
reaches a headless Run through the **Usage snapshot**, but the gate does not read it, so the
declaration is what the gate weighs against.
_Avoid_: quota, limit, capacity

**Usage ledger**:
What reports rolling weighted-token consumption. Knowingly under-counts, since it cannot see Claude
chat or other machines; the same blindness skews the 5-hour boundary it infers, which is what an
observed reset corrects. Referred to as "the ledger".
_Avoid_: usage tracker, meter, monitor

**Window**:
One of the two periods consumption is measured against. The 5-hour window opens with the first
message of the current block; the weekly window opens on Sunday. Neither is a lookback from now, so
a window has an opening instant and a reset instant, and both matter to the gate.
_Avoid_: period, interval, bucket, rolling window, last 5 hours, last 7 days

**Observed reset**:
A 5-hour reset instant the developer read off the provider's own display and wrote into the budget
document, believed ahead of the boundary the ledger infers from this machine's logs. The inference
is blind to the developer's other surfaces, and its error runs one way — a block opened by a message
the ledger never saw reads as later than it was — so the observed reset is how a boundary the ledger
cannot see gets corrected. One still to come states the block now open; one already past says the
blocks before it have ended; one more than five hours out names no block at all and is refused.
_Avoid_: reset override, manual window, pinned reset

**Provider limit**:
The usage limit the provider itself enforces, which the manager learns of only through a limit
refusal. The allowance is the developer's declaration of it and can be wrong, so the gate can say go
while the provider says no.
_Avoid_: usage limit, rate limit, quota, session limit (the provider's own wording, for one of its
windows)

**Limit refusal**:
A run, implementation, review, apply-review or rebase, that the provider limit refused: the agent
CLI's whole answer is the provider's own words, reset included. Neither gave up nor finished, so
never handed back on its own account: its ticket is left exactly as it was and an implementation
run's work is salvaged — except when the run also filed a blocking discovery, which hands the ticket
back instead, discarding rather than salvaging whatever it committed, exactly as **Discovery** says
for any other run. What it spent is recorded, and the invocation stands down either way, since every
run after it would be refused the same way.
_Avoid_: interrupted, limit reached, rate-limited

**Model refusal**:
A run, implementation, review, apply-review or rebase, that the agent CLI would not start on the
model it was given, because the name is unknown or unavailable. Carries the model name and the CLI's
own words. The ticket's model is the problem — its model label, or the model defaults for its kind —
not the agent, which never gave up, and not the setup, so it is neither gave up nor an
infrastructure failure.
_Avoid_: bad model, model error, invalid model

**Provider failure**:
A run, implementation, review, apply-review or rebase, that the agent started but the provider never
answered: down, overloaded or unreachable — or one that answered and then went silent mid-stream,
which reads the same as never answering once the run is killed for having gone quiet. The provider
is the problem, not the ticket, the agent or the setup, so it is neither gave up nor an
infrastructure failure, and never handed back on its own account: its ticket is left exactly as it
was, for a later firing to select again — except when the run also filed a blocking discovery, which
hands the ticket back instead, exactly as **Discovery** says for any other run. The invocation
stands down either way, as for any other cut-off run.
_Avoid_: outage, API error, provider down

**Stalled run**:
A run, implementation, review, apply-review or rebase, whose transcript has not grown for twenty
minutes while its container is still up — the provider answered and then went quiet mid-stream,
rather than never answering at all. Nothing else bounds a container whose API response goes silent
this way, so the sandbox kills it itself once its idle watchdog fires. Reads as a **Provider
failure** once killed: a stalled run and one that was never answered come back the same way.
_Avoid_: hung, wedged, frozen, timed out, stuck

**Cut off**:
A run the provider stopped before it finished: a limit refusal or a provider failure. Never handed
back on its own account: its ticket is left exactly as it was, what it spent is recorded, and the
invocation stands down, since every run after it would be stopped the same way — unless it also
filed a blocking discovery, which hands the ticket back instead, without changing the stand-down
(see **Discovery**). An implementation run's branch is discarded on a provider failure, same as any
other cut-off run's — but kept, as a salvage, on a limit refusal with commits and no blocking
discovery (see **Salvage**). Distinct from a budget exhaustion, which stops one run without saying
anything about the next.
_Avoid_: interrupted, killed, aborted

**Spend ceiling**:
The most a single run may spend, enforced by the agent CLI itself rather than by the gate. One
dollar figure for every ticket, or one per size label. The spend ceiling never reads `kinds`, so a
pull request ticket takes `unsizedCountsAs`'s ceiling whatever its kind's run estimate.
_Avoid_: budget, limit, cap

**Budget exhaustion**:
A run, implementation, review, apply-review or rebase, that its own spend ceiling stopped: the agent
CLI's envelope carries `subtype: "error_max_budget_usd"`. Not cut off in the sense that matters for
a stand-down: this run's own ceiling says nothing about the next run's, so — unlike a limit refusal
or a provider failure — it never stands the invocation down. Neither gave up nor finished, so never
handed back: its ticket is left exactly as it was, an implementation run's work is salvaged exactly
as a limit refusal's is, and what it spent is recorded.
_Avoid_: budget cutoff, spend limit hit, out of budget

**Concurrency limit**:
The most iterations one invocation has in progress at once, `maxConcurrentIterations` in the budget
document, defaulting to 1. The gate charges every iteration still in progress its own run estimate,
so raising this does not multiply an unaccounted overshoot — but an estimate set too low still lets
that many runs overshoot together, by as much as the largest ceiling in play, when the ceiling
differs by size.
_Avoid_: parallelism, workers, pool size

### Observability

**Journal**:
The machine-written account of every invocation: when it started, when it ended, and what it came
to. A document in the manager home alongside the state document — but a separate one: the state
document is keyed by project and rewritten wholesale, while the journal is append-only and keyed by
time, one record per invocation. Distinct from `trigger.log` too: that file is the raw output of
whatever a trigger ran, gitignored and local to this machine. So is the journal, but it records
outcomes rather than capturing output.
_Avoid_: log (`trigger.log` is the log), history, audit trail, invocations file

**Invocation record**:
One journal entry. Opened before the loop runs, closed with the report — including the entries the
invocation **freed** (project and ticket; empty when none), and where a published summary landed, or
a summary failure and where its kept summary landed.
_Avoid_: entry, row, event

**In flight**:
An invocation record that was opened and never closed. The invocation is either still running or
died before it could close.
_Avoid_: open, pending, stuck, orphaned

**Run in progress**:
One of the invocation's own **Run**s the manager has started and not yet seen end, carried on its
own in-flight invocation record: the kind of ticket it runs, the ticket's own repo and number, when
it started, where its session transcript lands, and, for a pull request ticket's run, the pull
request its ticket is bound to, and, once its agent has streamed an event, its progress: tool calls
so far, the last tool and when, and when the last event arrived. Recorded the moment the manager
starts the run — never parsed back out of a prompt or a container command line — and cleared the
moment the run ends, whatever it came to. What `status` reads to name each run an in-flight invocation has going, and its agent's own
recent steps, from the transcript the run names, and whether its stream has gone quiet.
_Avoid_: in-flight run, active run, live run

**Never reported**:
The invocation outcome the trigger writes for itself, rather than the loop writing it, when the
loop's process left no invocation record open at or after the instant it was spawned. Carries the
exit code that process gave the trigger — the one field no other outcome carries, since every other
outcome is the loop reporting on itself.
_Avoid_: missing, silent failure, unreported

**Armed**:
A trigger that is registered on this machine and still points at this manager home. Registration
alone is not armed: a cron line naming a path that no longer exists is registered and not armed.
_Avoid_: installed, enabled, active, live

**Stale**:
A schedule that is registered and pointing at this manager home, but whose cron line differs from the
one `scripts/install-triggers.sh` writes now. It still fires, so it is not unarmed — status reports it
as its own state and names `npm run triggers:install` to bring it up to date.
_Avoid_: outdated, out of date, unarmed

### The seam

**Port**:
One of the seven injected dependencies the loop reaches the outside world through: issue tracker,
repo host, sandbox, usage ledger, clock, store, progress. All but progress carry something back;
progress is written to only, never read.
_Avoid_: service, client, interface, dependency

**Adapter**:
A real implementation of a port.
_Avoid_: driver, provider, backend

**Fake**:
A working in-memory implementation of a port, used to exercise the loop in tests.
_Avoid_: mock, double, spy

**Progress**:
What the loop reports about an invocation while it runs, the instant something happens — an
iteration's selection, the gate's verdict, a container starting, a run ending, the provider refusing
mid-invocation, or a second interrupt abandoning what is still running. Written through its own
port, never read back, and never the reason an invocation fails: distinct from the summary, which is
the durable record an invocation writes once it is done, and would otherwise have to be either
chatty or terse to double as both.
_Avoid_: log, terminal output, streaming

**Sandbox**:
The container an unattended agent runs in, on a throwaway clone of one project. An implementation
run's branch is fetched back into the project's checkout; a review leaves no branch, and an
apply-review run pushes to its pull request's branch from inside the container, so nothing comes
back from either. A rebase run brings no branch back either, as an apply-review run does not — it
force-pushes to the pull request's branch from inside the container. The clone carries the
project's submodules, checked out at the commits it pins and populated on the host before the
container starts; a run whose submodule cannot be populated is refused. The clone is not kept.
The image it starts from is the shared one, or — for a project whose default branch carries
`.sandbox/Dockerfile` — a project image layered on it, built by the manager when stale (ADR 0014). A
project whose image fails to build has none of its runs started.
_Avoid_: box, VM, runner, environment

**Throwaway clone**:
The repository one run happens in: cloned from the project's checkout, deleted when the run ends,
and never the checkout itself. Shortened to _clone_ where the context is a run.
_Avoid_: workspace, worktree (it is neither), scratch directory

**Session transcript**:
The agent CLI's own record of one run, written inside the container as it goes. Named in the run's
own outcome, at a directory under `transcripts/` in the manager home made fresh for that run so two
in progress at once never collide, and kept there once the container is gone — unlike the throwaway
clone, so a run that hung or spent oddly can still be read back afterwards. Gitignored like
`trigger.log` rather than committed. Pruned at the start of the next invocation once its directory
has aged past the transcript retention period.
_Avoid_: log, session log, output

**Prune**:
What becomes of a session transcript's directory once it has aged past the transcript retention
period: removed at the start of the next invocation, before any run of that invocation opens a
directory of its own. Unlike discard, this is age-based housekeeping over a whole directory of past
runs, not one run's own branch; a directory that cannot be removed is warned about and left for the
next invocation to try again, never fatal to the invocation it runs in.
_Avoid_: clean up, discard, delete

**Harness**:
The skills setup: baked into the sandbox image, and scaffolded into each project repo.
_Avoid_: toolkit, framework, template
