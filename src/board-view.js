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
