/**
 * One finding of a UX or design review's report, ready to open as a ticket of
 * its own: see CONTEXT.md's "UX review ticket" and "Design review ticket".
 */
export interface ReviewFinding {
  /** The finding's own heading, after its number. */
  title: string;
  /** Everything under the heading — screen, repro, what is off, suggested fix — verbatim. */
  body: string;
  /** Where the fix belongs: the reviewed project, or the shared kit the report tagged. */
  belongsIn: "project" | "household-ui";
}

/** `### Finding 3: Title`, the heading the `ux-review` and `design-review` skills write each finding under. */
const HEADING = /^#{2,4}[ \t]+Finding[ \t]+\d+[ \t]*[:.\-–—][ \t]*(\S.*?)[ \t]*$/;

/** The report's own line naming the repo a finding's fix belongs in. */
const REPO_LINE = /^[ \t]*(?:[-*][ \t]+)?\**Repo\**[ \t]*:\**[ \t]*`?([A-Za-z0-9._-]+)`?[ \t]*$/im;

/**
 * Reads the findings out of a review's report, in order. `undefined` when it
 * holds none the loop can read — empty, or not in the heading shape the skills
 * ask for — so the caller hands the ticket back with the report as it always
 * did, rather than closing a review whose findings went unfiled.
 */
export function parseFindings(report: string): ReviewFinding[] | undefined {
  const findings: ReviewFinding[] = [];
  let current: { title: string; lines: string[] } | undefined;
  const finish = (): void => {
    if (current === undefined) {
      return;
    }
    const body = current.lines.join("\n").trim();
    const repo = REPO_LINE.exec(body)?.[1];
    findings.push({
      title: current.title,
      body,
      belongsIn: repo === "household-ui" ? "household-ui" : "project",
    });
  };
  for (const line of report.split("\n")) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      finish();
      current = { title: heading[1] ?? "", lines: [] };
    } else {
      current?.lines.push(line);
    }
  }
  finish();
  return findings.length === 0 ? undefined : findings;
}
