/** The agent CLI, overridable for a developer who invokes it differently. */
export const AGENT = process.env["SIDE_PROJECTS_AGENT"] || "claude";
