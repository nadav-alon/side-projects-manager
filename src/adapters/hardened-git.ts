import { execFile } from "node:child_process";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Checkout } from "../ports/checkout.ts";

const execute = promisify(execFile);

/**
 * Settings whose value names a program git would run, with what each is set
 * to instead: git's own default where it has one, otherwise nothing.
 */
const NEUTRAL_PROGRAMS: ReadonlyArray<readonly [key: string, value: string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.sshCommand", "ssh"],
  ["core.editor", "true"],
  ["core.pager", "cat"],
  ["core.askPass", ""],
  ["credential.helper", ""],
  ["gpg.program", "gpg"],
  ["gpg.ssh.program", "ssh-keygen"],
  ["gpg.x509.program", "gpgsm"],
  ["diff.external", ""],
  ["merge.tool", ""],
  ["sequence.editor", "true"],
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
  ["push.gpgsign", "false"],
  ["core.gitProxy", ""],
  ["core.alternateRefsCommand", ""],
];

/**
 * The last segment of a setting's name when it names a program, at any depth
 * and under any user-chosen section name: `filter.<name>.clean`,
 * `diff.<name>.textconv`, `merge.<name>.driver`, `credential.<url>.helper`,
 * `remote.<name>.uploadpack`.
 */
const PROGRAM_SETTING =
  /\.(?:clean|smudge|process|textconv|driver|helper|command|program|cmd|uploadpack|receivepack|vcs|gitproxy|alternaterefscommand|proxy|editor|tool)$/i;

/** What a program-naming setting is neutralised to when git has a default program for it. */
const DEFAULT_PROGRAM: ReadonlyArray<readonly [RegExp, string]> = [
  [/^remote\..*\.uploadpack$/i, "git-upload-pack"],
  [/^remote\..*\.receivepack$/i, "git-receive-pack"],
];

/**
 * The only settings a clone's own config keeps: what makes it a repository,
 * where its remotes are, and what its branches track. Everything else a run
 * wrote there is dropped rather than guessed at — git cannot override some
 * program-naming settings from outside (`remote.<name>.uploadpack` keeps the
 * repository's value, the first one given).
 */
const KEPT_SETTING =
  /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|extensions\.objectformat|remote\..+\.(?:url|pushurl|fetch)|branch\..+\.(?:remote|merge))$/i;

/** Rewrites `clone`'s own config down to `KEPT_SETTING`, atomically. */
async function sanitizeConfig(clone: Checkout): Promise<void> {
  const { stdout: located } = await execute("git", ["-C", clone, "rev-parse", "--git-path", "config"]);
  const config = path.resolve(clone, located.trim());
  const { stdout } = await execute("git", ["config", "--file", config, "--list", "-z"], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const kept = stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return newline === -1 ? ([entry, ""] as const) : ([entry.slice(0, newline), entry.slice(newline + 1)] as const);
    })
    .filter(([key]) => KEPT_SETTING.test(key));
  const staged = `${config}.sanitized-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(staged, "");
    for (const [key, value] of kept) {
      await execute("git", ["config", "--file", staged, "--add", key, value]);
    }
    await rename(staged, config);
  } finally {
    await rm(staged, { force: true });
  }
}

/** Every setting `clone`'s repository has, its own and the ones it includes, by name. */
async function settingNames(clone: Checkout): Promise<string[]> {
  const { stdout } = await execute("git", ["-C", clone, "config", "--list", "--includes", "-z"], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => entry.split("\n", 1)[0] ?? "");
}

/**
 * The environment that makes every hook inert and replaces each
 * program-naming setting in `clone`'s repository with a harmless one. Settings
 * given this way outrank the repository's, and key and value travel
 * separately, so a `=` in a section name cannot shift the split. Git's own
 * child processes (`upload-pack` on a fetch) inherit it.
 */
export async function hardenedEnv(
  clone: Checkout,
  trusted: Readonly<Record<string, string>> = {},
): Promise<NodeJS.ProcessEnv> {
  await sanitizeConfig(clone);
  const settings = new Map<string, string>(NEUTRAL_PROGRAMS);
  for (const name of await settingNames(clone)) {
    if (PROGRAM_SETTING.test(name) && !settings.has(name)) {
      settings.set(name, DEFAULT_PROGRAM.find(([pattern]) => pattern.test(name))?.[1] ?? "");
    }
  }
  // Re-inserted, not overwritten in place, so each comes last: git reads these one after
  // another, and a neutralised host-scoped helper read after a trusted `credential.helper`
  // would reset it.
  for (const [key, value] of Object.entries(trusted)) {
    settings.delete(key);
    settings.set(key, value);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(name)) {
      delete env[name];
    }
  }
  let index = 0;
  for (const [key, value] of settings) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
    index += 1;
  }
  env["GIT_CONFIG_COUNT"] = String(index);
  return env;
}

/** The only environment variables a caller may add to a hardened git command: the GitHub token the credential helper answers from. */
export type GitHubTokenEnv = { GH_TOKEN?: string; GITHUB_TOKEN?: string };

/** The pair of variables that carry `token` as the one GitHub credential, for a container and for the host's helper alike. */
export function gitHubTokenEnv(token: string): { GH_TOKEN: string; GITHUB_TOKEN: string } {
  return { GH_TOKEN: token, GITHUB_TOKEN: token };
}

/**
 * Runs `git` on `clone`, a repository a run could write to, so that nothing
 * the run left inside it executes on the host: hooks are off, and every
 * setting that names a program is neutralised first. Every host-side git
 * command on such a clone goes through here.
 *
 * `trusted` is settings of the host's own, applied after the hardening so
 * they take effect, such as a credential helper the host chose. `env` is
 * the token that helper answers from, and nothing else: its type names only
 * the token variables, so it cannot replace a hardening one.
 */
export async function hostGit(
  clone: Checkout,
  args: readonly string[],
  options: {
    maxBuffer?: number;
    trusted?: Readonly<Record<string, string>>;
    env?: Readonly<GitHubTokenEnv>;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const env = { ...(await hardenedEnv(clone, options.trusted)), ...options.env };
  const { stdout, stderr } = await execute("git", ["-C", clone, ...args], {
    env,
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
  });
  return { stdout, stderr };
}
