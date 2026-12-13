declare const projectCredentialBrand: unique symbol;

/**
 * A project's run credential, by reference: the name of the environment
 * variable, kept in the manager home's own environment file, whose value is
 * the GitHub token an implementation, apply-review or rebase run on that
 * project carries. The registry holds only the name; the secret itself never
 * enters it, and never sits under a path a run mounts.
 *
 * Branded, so an arbitrary string cannot stand in for one. Values enter
 * through `projectCredential` or `isProjectCredential`, which are the only
 * places the shape is checked.
 */
export type ProjectCredential = string & { readonly [projectCredentialBrand]: true };

/** The names the manager's own credentials already answer to: a project's must be a distinct one. */
const RESERVED = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_REVIEW_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

/** An upper-case environment variable name, never one of the manager's own. */
const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]*$/;

/** Whether `value` is shaped like the name of a project's credential variable. */
export function isProjectCredential(value: string): value is ProjectCredential {
  return CREDENTIAL_NAME.test(value) && !RESERVED.has(value);
}

/** Narrows `value` to a `ProjectCredential`, throwing if it is not shaped like one. */
export function projectCredential(value: string): ProjectCredential {
  if (!isProjectCredential(value)) {
    throw new TypeError(`Not a project credential name: ${JSON.stringify(value)}`);
  }
  return value;
}
