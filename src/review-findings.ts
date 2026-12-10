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
  belongsIn: FindingHome;
}

/** The shared kit's repo name: a finding tagged for it is filed there, in the reviewed project's owner's account. */
export const KIT_REPO = "household-ui";

/** Where a finding's fix belongs: the reviewed project, or the shared kit. */
export type FindingHome = "project" | typeof KIT_REPO;

/**
 * `### Finding 3: Title`, the heading the `ux-review` and `design-review`
 * skills write each finding under. The separator is optional: `### Finding 3`
 * and `### Finding 3 Title` are findings too.
 */
const HEADING = /^(#{2,4})[ \t]+Finding[ \t]+\d+(?:[ \t]*[:.\-–—][ \t]*|[ \t]+|[ \t]*$)(.*?)[ \t]*$/;

/** Any markdown heading, capturing its `#` run. */
const ANY_HEADING = /^(#{1,6})[ \t]+\S/;

/** A horizontal rule, which ends a finding as a heading does. */
const RULE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/** A line that announces a finding in some shape the heading does not read, such as `**Finding 2: …**`. */
const UNREAD_FINDING = /^[ \t]*[#*_>\-\s]*Finding[ \t]+\d+\b/i;

/** The report's own line naming the repo a finding's fix belongs in. */
const REPO_LINE = /^[ \t]*(?:[-*][ \t]+)?\**Repo\**[ \t]*:.*$/im;

/**
 * Reads the findings out of a review's report, in order. A finding ends at
 * the next heading of its own level or higher, or at a horizontal rule, so a
 * trailing summary is not filed with it. `undefined` when the report holds
 * none the loop can read — empty, or not in the heading shape the skills ask
 * for — or announces a finding it cannot read, so the caller hands the ticket
 * back with the report as it always did, rather than closing a review whose
 * findings went unfiled.
 */
export function parseFindings(report: string): ReviewFinding[] | undefined {
  const findings: ReviewFinding[] = [];
  let current: { title: string; level: number; lines: string[] } | undefined;
  const finish = (): void => {
    if (current === undefined) {
      return;
    }
    const body = current.lines.join("\n").trim();
    const repoLine = REPO_LINE.exec(body)?.[0] ?? "";
    findings.push({
      title: current.title,
      body,
      belongsIn: repoLine.toLowerCase().includes(KIT_REPO) ? KIT_REPO : "project",
    });
    current = undefined;
  };
  for (const line of report.split("\n")) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      finish();
      const [, hashes = "", title = ""] = heading;
      current = {
        title: title === "" ? line.replace(/^#+[ \t]+/, "").trim() : title,
        level: hashes.length,
        lines: [],
      };
    } else if (UNREAD_FINDING.test(line)) {
      return undefined;
    } else if (current !== undefined) {
      const level = ANY_HEADING.exec(line)?.[1]?.length;
      if (RULE.test(line) || (level !== undefined && level <= current.level)) {
        finish();
      } else {
        current.lines.push(line);
      }
    }
  }
  finish();
  return findings.length === 0 ? undefined : findings;
}
