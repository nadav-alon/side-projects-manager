import { execFile } from "node:child_process";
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
];

/**
 * The last segment of a setting's name when it names a program, at any depth
 * and under any user-chosen section name: `filter.<name>.clean`,
 * `diff.<name>.textconv`, `merge.<name>.driver`, `credential.<url>.helper`.
 */
const PROGRAM_SETTING = /\.(?:clean|smudge|process|textconv|driver|helper|command|program)$/i;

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
 * `-c` arguments that disable every hook and replace each program-naming
 * setting in `clone`'s repository with a harmless one. Command-line settings
 * outrank the repository's, so nothing it holds is executed.
 */
async function hardening(clone: Checkout): Promise<string[]> {
  const settings = new Map<string, string>(NEUTRAL_PROGRAMS);
  for (const name of await settingNames(clone)) {
    if (PROGRAM_SETTING.test(name) && !settings.has(name)) {
      settings.set(name, "");
    }
  }
  return [...settings].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

/**
 * Runs `git` on `clone`, a repository a run could write to, so that nothing
 * the run left inside it executes on the host: hooks are off, and every
 * setting that names a program is neutralised first. Every host-side git
 * command on such a clone goes through here.
 *
 * `trusted` is `-c` settings of the host's own, applied after the hardening
 * so they take effect, such as a credential helper the host chose.
 */
export async function hostGit(
  clone: Checkout,
  args: readonly string[],
  options: { maxBuffer?: number; trusted?: Readonly<Record<string, string>> } = {},
): Promise<{ stdout: string; stderr: string }> {
  const trusted = Object.entries(options.trusted ?? {}).flatMap(([key, value]) => [
    "-c",
    `${key}=${value}`,
  ]);
  const { stdout, stderr } = await execute(
    "git",
    ["-C", clone, ...(await hardening(clone)), ...trusted, ...args],
    options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer },
  );
  return { stdout, stderr };
}
