// The Board tab's logic, plain JS the page loads as a module and the tests import.

/** The Board's columns, left to right. */
export const COLUMNS = [
  { id: "triage", title: "Triage" },
  { id: "ready-agent", title: "Ready · agent" },
  { id: "ready-human", title: "Ready · human" },
  { id: "in-pr", title: "In PR" },
  { id: "done", title: "Done" },
];

const hasLabel = (issue, name) =>
  issue.labels.some((label) => label.toLowerCase() === name);

/**
 * The column an issue sits in, or undefined where the Board shows no card for
 * it: a `wontfix`, a supertask, a machine ticket (a badge on the ticket it
 * serves), or an open issue in no triage state.
 */
export function columnOf(issue) {
  if (hasLabel(issue, "wontfix") || issue.supertask || issue.kind !== "implementation") {
    return undefined;
  }
  if (issue.state === "closed") {
    return "done";
  }
  if (issue.pullRequest !== undefined) {
    return "in-pr";
  }
  if (hasLabel(issue, "needs-triage") || hasLabel(issue, "needs-info")) {
    return "triage";
  }
  if (hasLabel(issue, "ready-for-agent")) {
    return "ready-agent";
  }
  if (hasLabel(issue, "ready-for-human")) {
    return "ready-human";
  }
  return undefined;
}

const valueOf = (issue, prefix) =>
  issue.labels
    .find((label) => label.toLowerCase().startsWith(prefix))
    ?.slice(prefix.length);

/**
 * The cards of every project's board, by column. A card carries the Queue
 * tab's fields — title, repo#number, priority, size, blockers, pull request,
 * model, turboable — plus `parent`, the chip of the supertask it belongs to,
 * and `machineTickets`, the kinds of open machine tickets that serve it.
 * A blocked card has `blocked` set and its `blockers` listed, repo included.
 */
export function boardCards(snapshot) {
  const cards = [];
  for (const project of snapshot.projects) {
    if (!("issues" in project)) {
      continue;
    }
    const machine = project.issues.filter(
      (issue) => issue.state === "open" && issue.kind !== "implementation",
    );
    for (const issue of project.issues) {
      const column = columnOf(issue);
      if (column === undefined) {
        continue;
      }
      const blockers = (issue.openBlockers ?? []).map(
        ({ repo, number }) => (repo === project.repo ? `#${number}` : `${repo}#${number}`),
      );
      cards.push({
        repo: project.repo,
        number: issue.number,
        title: issue.title,
        url: issue.url,
        column,
        priority: valueOf(issue, "priority:"),
        size: valueOf(issue, "size:"),
        model: valueOf(issue, "model:"),
        turboable: hasLabel(issue, "turboable"),
        blocked: blockers.length > 0,
        blockers,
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
