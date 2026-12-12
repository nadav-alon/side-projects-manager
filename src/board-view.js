// The Board tab's logic, plain JS the page loads as a module and the tests import.

/** The always-shown columns, left to right; `visibleColumns` adds Parked ahead of them while its toggle is on. */
export const COLUMNS = [
  { id: "triage", title: "Triage" },
  { id: "ready-agent", title: "Ready · agent" },
  { id: "ready-human", title: "Ready · human" },
  { id: "in-pr", title: "In PR" },
  { id: "done", title: "Done" },
];

const PARKED_KEY = "board.showParked";

/** The Parked column, left of Triage: shown only while the header toggle is on. */
const PARKED_COLUMN = { id: "parked", title: "Parked" };

/** The columns on show, left to right: Parked leads them while its toggle is on. */
export function visibleColumns(showParked) {
  return showParked ? [PARKED_COLUMN, ...COLUMNS] : COLUMNS;
}

/** The header toggle's label: the parked cards counted whether the column is shown or not. */
export function parkedToggleLabel(cards) {
  return "Parked (" + cards.filter((card) => card.column === PARKED_COLUMN.id).length + ")";
}

/** Whether the Parked column is on, read from `storage`; off where nothing is saved or storage throws. */
export function loadShowParked(storage) {
  try { return storage.getItem(PARKED_KEY) === "true"; } catch { return false; }
}

/** Remembers whether the Parked column is on in `storage`; a storage that throws is ignored. */
export function saveShowParked(storage, showParked) {
  try { storage.setItem(PARKED_KEY, String(showParked)); } catch {}
}

/** The kinds that are cards: a ux, design or spec review serves a project or supertask, no single card. */
const CARD_KINDS = ["implementation", "ux-review", "design-review", "spec-review"];

/** The labels that say a ticket is in triage. */
const TRIAGE_LABELS = ["needs-triage", "needs-info", "needs-grilling"];

const hasLabel = (issue, name) =>
  issue.labels.some((label) => label.toLowerCase() === name);

/**
 * The column an issue sits in, or undefined where the Board shows no card for
 * it: a `wontfix`, a supertask, a machine ticket (a badge on the ticket it
 * serves), or a `parked` one. An open ticket with no triage label is untriaged:
 * a Triage card.
 */
export function columnOf(issue) {
  if (hasLabel(issue, "wontfix") || issue.supertask || !CARD_KINDS.includes(issue.kind)) {
    return undefined;
  }
  if (issue.state === "closed") {
    return "done";
  }
  if (issue.pullRequest !== undefined) {
    return "in-pr";
  }
  if (hasLabel(issue, "parked")) {
    return PARKED_COLUMN.id;
  }
  if (TRIAGE_LABELS.some((name) => hasLabel(issue, name))) {
    return "triage";
  }
  if (hasLabel(issue, "ready-for-agent")) {
    return "ready-agent";
  }
  if (hasLabel(issue, "ready-for-human")) {
    return "ready-human";
  }
  if (hasLabel(issue, "parked")) {
    return undefined;
  }
  // no triage label at all
  return "triage";
}

const valueOf = (issue, prefix) =>
  issue.labels
    .find((label) => label.toLowerCase().startsWith(prefix))
    ?.slice(prefix.length);

/**
 * The cards of every project's board, by column. A card carries the Queue
 * tab's fields — title, repo#number, priority, size, blockers, pull request,
 * model, turboable — plus `kind`, the ticket's kind, `parent`, the chip of the
 * supertask it belongs to, and `machineTickets`, the kinds of open machine
 * tickets that serve it. A blocked card has `blocked` set and its `blockers`
 * listed, repo included, with `blockerKeys` naming each as `repo#number`
 * whatever its repo, so the page can find the blocking card.
 */
export function boardCards(snapshot) {
  const cards = [];
  for (const project of snapshot.projects) {
    if (!("issues" in project)) {
      continue;
    }
    const machine = project.issues.filter(
      (issue) => issue.state === "open" && !CARD_KINDS.includes(issue.kind),
    );
    for (const issue of project.issues) {
      const column = columnOf(issue);
      if (column === undefined) {
        continue;
      }
      const openBlockers = issue.openBlockers ?? [];
      const blockers = openBlockers.map(
        ({ repo, number }) => (repo === project.repo ? `#${number}` : `${repo}#${number}`),
      );
      cards.push({
        repo: project.repo,
        number: issue.number,
        title: issue.title,
        url: issue.url,
        column,
        kind: issue.kind,
        priority: valueOf(issue, "priority:"),
        size: valueOf(issue, "size:"),
        model: valueOf(issue, "model:"),
        turboable: hasLabel(issue, "turboable"),
        needsGrilling: hasLabel(issue, "needs-grilling"),
        noTriageLabel: column === "triage" && !TRIAGE_LABELS.some((name) => hasLabel(issue, name)),
        blocked: blockers.length > 0,
        blockers,
        blockerKeys: openBlockers.map(({ repo, number }) => `${repo}#${number}`),
        ...(issue.pullRequest !== undefined && { pullRequest: issue.pullRequest }),
        ...(issue.parent !== undefined && { parent: issue.parent }),
        machineTickets: machine
          .filter((ticket) => ticket.parent?.number === issue.number)
          .map((ticket) => ticket.kind),
      });
    }
  }
  return cards;
}

/** Hues are spread round the wheel in steps of this many degrees (24 hues). */
const HUE_STEP = 15;
const HUES = Array.from({ length: 360 / HUE_STEP }, (_, i) => i * HUE_STEP);

/**
 * A project's colour: a fixed palette entry picked by a stable hash (FNV-1a)
 * of its repo slug alone, so it is the same on every load and no other
 * project being added or paused moves it. Mid lightness, so it reads on both
 * a light and a dark page.
 */
export function projectColour(repo) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < repo.length; i++) {
    hash = Math.imul(hash ^ repo.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `hsl(${HUES[hash % HUES.length]} 65% 45%)`;
}

/**
 * The open supertasks on the board, for its sidebar: `repo`, `number`, `title` and
 * how many of its sub-issues are closed, of how many — where the board read
 * them. `repos` is the set of projects switched on (all, when absent).
 */
export function supertasksOf(snapshot, { repos } = {}) {
  const found = [];
  for (const project of snapshot.projects) {
    if (!("issues" in project) || (repos !== undefined && !repos.has(project.repo))) {
      continue;
    }
    for (const issue of project.issues) {
      if (!issue.supertask || issue.state !== "open" || hasLabel(issue, "wontfix")) {
        continue;
      }
      found.push({
        repo: project.repo,
        number: issue.number,
        title: issue.title,
        url: issue.url,
        closed: issue.subIssueCounts?.closed,
        total: issue.subIssueCounts?.total,
      });
    }
  }
  return found;
}

/**
 * The cards a filter leaves. `repos` is the set of projects switched on
 * (all, when absent); `supertask`, when given as `{ repo, number }`, narrows
 * the board to that supertask's children.
 */
export function filterCards(cards, { repos, supertask } = {}) {
  return cards.filter(
    (card) =>
      (repos === undefined || repos.has(card.repo)) &&
      (supertask === undefined ||
        (card.repo === supertask.repo && card.parent?.number === supertask.number)),
  );
}

const HOLDING_LABELS = ["needs-grilling", "ready-for-human", "needs-triage", "needs-info", "parked"];

/** Why the loop will not pick a ticket that is neither a supertask nor blocked: the triage label holding it. */
function holdReason(issue) {
  const label = HOLDING_LABELS.find((name) => hasLabel(issue, name));
  if (label !== undefined) return label;
  return hasLabel(issue, "ready-for-agent") ? "not selectable" : "no triage label";
}

const VERDICTS = {
  selected: "selected next",
  paused: "paused",
  deferred: "waiting behind another project",
  "already-worked-today": "worked today, nothing else selectable",
  "no-eligible-tickets": "nothing eligible",
};

/**
 * The Queue tab: one section per project in the loop's walk order (the project
 * it selects next first), each with its verdict and its open tickets — the
 * eligible ones in selection order, then the held ones, each with the `reason`
 * it is held (a supertask, blocked, the triage label holding it, "no triage label", or
 * "not selectable" for a `ready-for-agent` ticket the loop skips anyway). A project the
 * board could not read has an `error` and no tickets.
 */
export function queueSections(snapshot) {
  const rank = (project) => project.queueRank ?? Infinity;
  return snapshot.projects
    .map((project, index) => ({ project, index }))
    .sort((a, b) => (rank(a.project) === rank(b.project) ? a.index - b.index : rank(a.project) < rank(b.project) ? -1 : 1))
    .map(({ project }) => {
      if ("error" in project) {
        return { repo: project.repo, error: project.error, tickets: [] };
      }
      const verdict = project.paused ? "paused" : project.verdict;
      // The loop never considers a paused project, so the Queue tab lists none of its tickets.
      const open = project.paused ? [] : project.issues.filter((issue) => issue.state === "open");
      const ticket = (issue, reason) => ({
        title: issue.title,
        url: issue.url,
        repo: project.repo,
        number: issue.number,
        priority: valueOf(issue, "priority:"),
        size: valueOf(issue, "size:"),
        model: valueOf(issue, "model:"),
        turboable: hasLabel(issue, "turboable"),
        blockers: (issue.openBlockers ?? []).map(({ repo, number }) => `${repo}#${number}`),
        ...(issue.pullRequest !== undefined && { pullRequest: issue.pullRequest }),
        ...(reason !== undefined && { reason }),
      });
      return {
        repo: project.repo,
        verdict: VERDICTS[verdict] ?? verdict ?? "unknown",
        tickets: [
          ...open
            .filter((issue) => issue.queuePosition !== undefined)
            .sort((a, b) => a.queuePosition - b.queuePosition)
            .map((issue) => ticket(issue)),
          ...open
            .filter((issue) => issue.queuePosition === undefined)
            .map((issue) =>
              ticket(
                issue,
                issue.supertask ? "supertask" : (issue.openBlockers ?? []).length > 0 ? "blocked" : holdReason(issue),
              ),
            ),
        ],
      };
    });
}

const two = (value) => String(value).padStart(2, "0");

/** The local calendar day of `date`, "2026-12-09". */
const localDay = (date) => date.getFullYear() + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate());

/**
 * The snapshot's read time in the browser's local time, to the minute ("13:36"),
 * with the local date ahead of it ("2026-12-09 13:36") when it is not `now`'s day.
 */
export function readTime(iso, now = new Date()) {
  const read = new Date(iso);
  const time = two(read.getHours()) + ":" + two(read.getMinutes());
  return localDay(read) === localDay(now) ? time : localDay(read) + " " + time;
}

/**
 * What the Board and Queue tabs say of each project whose read was cut off —
 * more open issues than one read keeps — so some of what they show for it may
 * be missing. Empty when every project was read whole. A cut closed read is
 * not named here: `columnHeading` marks the Done count instead.
 */
export function truncationNotices(snapshot) {
  return snapshot.projects
    .filter((project) => project.truncated)
    .map((project) => project.repo + ": its read was cut off, as more issues exist than one read keeps, so some are missing here.");
}

/**
 * The line the Landed tab ends with when any project's announcements read was cut off — more
 * tickets closed as completed in the window than one read keeps. The read is newest first, so
 * only the oldest are missing. `undefined` when every project was read whole.
 */
export function landedTail(snapshot, repos) {
  return snapshot.projects.some((project) => project.landedTruncated && (repos === undefined || repos.has(project.repo)))
    ? "Older announcements are not shown: more tickets closed in the last 30 days than one read keeps."
    : undefined;
}

/**
 * One line per project `repos` shows (every project, absent) whose announcements could not be read,
 * naming why: the Landed tab is missing that project's announcements, and the rest of the board is
 * not.
 */
export function landedFailures(snapshot, repos) {
  return snapshot.projects
    .filter((project) => project.landedError !== undefined && (repos === undefined || repos.has(project.repo)))
    .map((project) => project.repo + ": its announcements could not be read, so they are missing here: " + project.landedError);
}

/**
 * A Board column's heading with its card count, as "Done (3)". Done's count reads "200+" when the
 * closed read of a project `repos` shows (every project, absent) was cut off: its oldest cards are
 * missing by design, so the count says so rather than a warning.
 */
export function columnHeading(column, count, snapshot, repos) {
  const cut =
    column.id === "done" &&
    snapshot.projects.some((project) => project.doneTruncated && (repos === undefined || repos.has(project.repo)));
  return column.title + " (" + count + (cut ? "+" : "") + ")";
}

/**
 * What the Queue tab says above its sections when the loop will not work the
 * queue it shows: the halt is engaged, so "selected next" below holds only
 * once the snapshot's `resumeCommand` (`RESUME_COMMAND`
 * in `src/halt.ts`) clears it. `undefined` when nothing stops the loop.
 */
export function queueNotice(snapshot) {
  return snapshot.halted
    ? "The loop is halted: nothing below will be worked until you run `" + snapshot.resumeCommand + "`."
    : undefined;
}

/**
 * The progress a supertask's picker entry shows: nothing where its counts are
 * unknown, "no sub-issues" at none, else "closed/total closed".
 */
export function supertaskProgress(entry) {
  if (entry.total === undefined) {
    return "";
  }
  if (entry.total === 0) {
    return " no sub-issues";
  }
  return " " + entry.closed + "/" + entry.total + " closed";
}

/**
 * The Landed tab: the announcements of every project, grouped by the
 * local day the ticket closed, newest day first and, within a day, newest first. Each entry carries
 * its `repo`, `number`, `title`, `url`, `announcement` and whether it is a `supertask`. Empty where
 * nothing landed.
 */
export function landedDays(snapshot, { repos } = {}) {
  const entries = [];
  for (const project of snapshot.projects) {
    if (!("landed" in project) || (repos !== undefined && !repos.has(project.repo))) {
      continue;
    }
    for (const landed of project.landed) {
      entries.push({ repo: project.repo, closedAt: new Date(landed.closedAt), landed });
    }
  }
  entries.sort((a, b) => b.closedAt - a.closedAt);
  const days = [];
  for (const { repo, closedAt, landed } of entries) {
    const day = localDay(closedAt);
    if (days.at(-1)?.day !== day) {
      days.push({ day, entries: [] });
    }
    const { number, title, url, supertask, announcement } = landed;
    days.at(-1).entries.push({ repo, number, title, url, supertask, announcement });
  }
  return days;
}

/** How long a usage observation stays fresh; an older one is dimmed with its age. */
export const USAGE_STALE_MS = 15 * 60 * 1000;

const USAGE_LABELS = [
  { window: "fiveHour", label: "5h" },
  { window: "weekly", label: "week" },
];

/** A span as its two largest units, "3d4h", "2h10m", "40m"; under a minute is "0m". */
function span(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return days + "d" + hours + "h";
  if (hours > 0) return hours + "h" + (minutes % 60) + "m";
  return minutes + "m";
}

/**
 * The header's usage meters for `snapshot` at `nowMs`, the 5-hour window then the weekly one. `level` is
 * "warn" from 75% used, "critical" from 90%, else "ok"; a window never observed is `muted`, and one observed
 * more than {@link USAGE_STALE_MS} ago is `dimmed` with `age` saying how long.
 */
export function usageMeters(snapshot, nowMs) {
  return USAGE_LABELS.map(({ window, label }) => {
    const observation = snapshot?.[window];
    if (!observation) return { window, text: label + " —", level: "ok", muted: true, dimmed: false };
    const reset = observation.resetsAt * 1000 - nowMs;
    const percent = Math.round(observation.usedPercentage);
    const expired = reset <= 0;
    const text = expired ? label + " 0% · reset" : label + " " + percent + "% · resets " + span(reset);
    const level = expired ? "ok" : percent >= 90 ? "critical" : percent >= 75 ? "warn" : "ok";
    const stale = nowMs - observation.observedAt > USAGE_STALE_MS;
    return { window, text, level, muted: false, dimmed: stale, ...(stale ? { age: "as of " + span(nowMs - observation.observedAt) + " ago" } : {}) };
  });
}
