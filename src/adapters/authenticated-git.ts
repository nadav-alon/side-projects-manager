import type { Checkout } from "../ports/checkout.ts";
import { errorMessage } from "../error-message.ts";
import { hostGit } from "./hardened-git.ts";

/** The credential helper the host sets on a clone it talks to the repo host from, answering from `GH_TOKEN`. */
export const GH_CREDENTIAL_HELPER = "!gh auth git-credential";

/** What git prints when its credential helper gave it no username. */
const NO_CREDENTIAL = /could not read (?:Username|Password)/;

const ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;

/** The host's git failed to authenticate: the credential helper answered with nothing. */
export class MissingGitCredential extends Error {
  constructor(args: readonly string[], cause: string) {
    super(
      `git ${args.join(" ")} had no credential to authenticate with: \`gh auth git-credential\` returned none, so GH_TOKEN (or the project's own credential variable) was empty or unreadable in the loop's environment and \`gh\` had no login of its own. Git said: ${cause}`,
    );
    this.name = "MissingGitCredential";
  }
}

/**
 * `hostGit` on `clone` with the host's `gh` credential helper, for a command
 * that reaches the repo host. `env` carries the token the helper answers
 * from when it is not the loop's own.
 *
 * A helper that gave git no credential is tried again, since that is often a
 * moment's trouble reading the token; when every attempt gets none, throws a
 * `MissingGitCredential` naming the missing credential rather than git's bare
 * "could not read Username".
 */
export async function authenticatedGit(
  clone: Checkout,
  args: readonly string[],
  options: {
    env?: Readonly<Record<string, string>>;
    git?: typeof hostGit;
    retryDelayMs?: number;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const git = options.git ?? hostGit;
  const delay = options.retryDelayMs ?? RETRY_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await git(clone, args, {
        trusted: { "credential.helper": GH_CREDENTIAL_HELPER },
        ...(options.env !== undefined && { env: options.env }),
      });
    } catch (error: unknown) {
      const message = errorMessage(error);
      if (!NO_CREDENTIAL.test(message)) {
        throw error;
      }
      if (attempt >= ATTEMPTS) {
        throw new MissingGitCredential(args, message);
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
