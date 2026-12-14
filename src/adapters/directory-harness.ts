import { execFile } from "node:child_process";
import { access, copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type {
  Checkout,
  Harness,
  InstallOptions,
  Scaffold,
  StandardsPreset,
  UniformComparison,
} from "../ports/index.ts";
import { CI_FILE, isMergeTrailer, PAGES_FILE, STANDARDS_FILE, UNIFORM_FILES, UnknownPreset } from "../ports/index.ts";
import { MANAGER_HOME } from "./manager-home.ts";

/** Where the generated, project-specific instructions go. */
const INSTRUCTIONS_FILE = "AGENTS.md";

/** The manager's presets, one markdown file per name. Never copied as a directory. */
const PRESETS_DIRECTORY = "docs/project-standards-presets";

/** What a project with no preset starts with. */
const STANDARDS_STUB = `# Project standards

This project has no rules beyond the uniform ones in \`docs/agents/coding-standards.md\`.
`;

/** Where the project's own workflows live; any file here means the project has CI of its own. */
const WORKFLOWS_DIRECTORY = ".github/workflows";

/**
 * What a project with no CI starts with: its own typecheck and test scripts,
 * on every pull request, so a pull request is never left waiting on checks
 * that no workflow will ever report. The npm steps run only where there is a
 * `package.json`, and a script the project does not define is skipped rather
 * than failed, so a pull request with nothing to check still goes green.
 */
export const CI_WORKFLOW = `name: CI

on:
  pull_request:

permissions:
  contents: read

jobs:
  verify:
    name: Typecheck and test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0

      - if: hashFiles('package.json') != ''
        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: 22.x

      - if: hashFiles('package.json') != ''
        run: if [ -f package-lock.json ]; then npm ci; else npm install; fi

      - if: hashFiles('package.json') != ''
        run: npm run typecheck --if-present

      - if: hashFiles('package.json') != ''
        run: npm test --if-present
`;

/**
 * What a project that deploys to GitHub Pages starts with: build with
 * `npm run build`, upload `dist/`, deploy on every push to main. Only `main`
 * is supported: a repo whose default branch is named otherwise gets Pages
 * enabled but never deploys until the trigger is edited. Every step after
 * checkout is guarded on a `package.json`, like the CI workflow's, so the
 * scaffold push, which carries no code yet, does not fail the build. Pages
 * itself is enabled on the repo separately; `configure-pages` finds no site
 * until it is.
 */
export const PAGES_WORKFLOW = `name: Pages

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0

      - if: hashFiles('package.json') != ''
        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: 22.x

      - if: hashFiles('package.json') != ''
        run: if [ -f package-lock.json ]; then npm ci; else npm install; fi

      - if: hashFiles('package.json') != ''
        run: npm run build

      - if: hashFiles('package.json') != ''
        uses: actions/configure-pages@983d7736d9b0ae728b81ab479565c72886d7745b # v5.0.0

      - if: hashFiles('package.json') != ''
        uses: actions/upload-pages-artifact@56afc609e74202658d3ffba0e8f6dda462b719fa # v3.0.1
        with:
          path: dist

      - if: hashFiles('package.json') != ''
        id: deployment
        uses: actions/deploy-pages@d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e # v4.0.5
`;

/**
 * The harness as files copied out of `source`, which is the manager's own
 * checkout unless a test says otherwise.
 *
 * Uniform files are overwritten, because a project whose copy has drifted is a
 * project reading conventions nobody maintains. The instructions file, the
 * standards file and the CI workflow are not: once a project has said something
 * about itself, that is the project's, and re-scaffolding must not talk over
 * it. The CI workflow is also written only to a checkout with no workflows of
 * its own, so a repo that already has CI under another name is not given a second.
 */
export function directoryHarness(source: string = MANAGER_HOME): Harness {
  return {
    deploysToPages,

    async install(
      directory: Checkout,
      instructions: string,
      standards: string,
      options: InstallOptions = {},
    ): Promise<Scaffold> {
      if (
        options.pages === true &&
        (await exists(path.join(directory, PAGES_FILE))) &&
        !(await deploysToPages(directory))
      ) {
        throw new Error(
          `${PAGES_FILE} already exists and does not deploy with actions/deploy-pages, so --pages cannot write its workflow. Rename or remove it, or deploy Pages from it and enable Pages yourself.`,
        );
      }

      const paths: string[] = [];
      const overwritten: string[] = [];

      // Asked before the uniform files land, because some of them are workflows.
      const hadWorkflows = (await presetFiles(path.join(directory, WORKFLOWS_DIRECTORY))).length > 0;

      const writeOnce = async (file: string, contents: string): Promise<void> => {
        const to = path.join(directory, file);
        if (await exists(to)) {
          return;
        }
        await mkdir(path.dirname(to), { recursive: true });
        await writeFile(to, contents, "utf8");
        paths.push(file);
      };

      for (const file of UNIFORM_FILES) {
        const to = path.join(directory, file);
        // Asked before the copy, because afterwards every one of them exists.
        if (await exists(to)) {
          overwritten.push(file);
        }
        await mkdir(path.dirname(to), { recursive: true });
        await copyFile(path.join(source, file), to);
        paths.push(file);
      }

      await writeOnce(INSTRUCTIONS_FILE, instructions);
      await writeOnce(STANDARDS_FILE, standards);
      if (!hadWorkflows) {
        await writeOnce(CI_FILE, CI_WORKFLOW);
      }
      if (options.pages === true && !(await deploysToPages(directory))) {
        await writeOnce(PAGES_FILE, PAGES_WORKFLOW);
      }

      return { paths, overwritten };
    },

    async standards(preset?: StandardsPreset): Promise<string> {
      if (preset === undefined) {
        return STANDARDS_STUB;
      }
      const presets = path.join(source, PRESETS_DIRECTORY);
      const names = (await presetFiles(presets))
        .filter((file) => file.endsWith(".md"))
        .map((file) => file.slice(0, -".md".length))
        .sort();
      if (!names.includes(preset)) {
        throw new UnknownPreset(preset, names);
      }
      return readFile(path.join(presets, `${preset}.md`), "utf8");
    },

    async sync(directory: Checkout): Promise<string[]> {
      const changed: string[] = [];

      for (const file of UNIFORM_FILES) {
        const to = path.join(directory, file);
        const from = path.join(source, file);
        // Asked before the copy, so a file already in step is left with its
        // own mtime, rather than the copy this would otherwise become.
        if (await sameContent(to, from)) {
          continue;
        }
        changed.push(file);
        await mkdir(path.dirname(to), { recursive: true });
        await copyFile(from, to);
      }

      return changed;
    },

    async compareUniform(file: string, content: string): Promise<UniformComparison> {
      if (!(UNIFORM_FILES as readonly string[]).includes(file)) {
        return "different";
      }
      const bytes = Buffer.from(content, "utf8");
      const [current, ...earlier] = await mastersVersions(source, file);
      if (current !== undefined && bytes.equals(current)) {
        return "current";
      }
      for (const version of earlier) {
        if (bytes.equals(version)) {
          return "earlier";
        }
      }
      return "different";
    },

    async unvouchedUniform(files: string[]): Promise<string[]> {
      const unvouched: string[] = [];
      for (const file of files) {
        if (!(await isVouchedFor(source, file))) {
          unvouched.push(file);
        }
      }
      return unvouched;
    },
  };
}

async function deploysToPages(directory: Checkout): Promise<boolean> {
  const workflows = path.join(directory, WORKFLOWS_DIRECTORY);
  for (const name of await presetFiles(workflows)) {
    if (!/\.ya?ml$/i.test(name)) {
      continue;
    }
    const text = await readFile(path.join(workflows, name), "utf8");
    if (/uses:\s*actions\/deploy-pages\b/.test(text)) {
      return true;
    }
  }
  return false;
}

/** The files in the presets directory; none when the manager has no such directory yet. */
async function presetFiles(presets: string): Promise<string[]> {
  try {
    return await readdir(presets);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** Whether `to` exists and holds exactly what `from` does. A missing `to` never matches. */
async function sameContent(to: string, from: string): Promise<boolean> {
  let existing: Buffer;
  try {
    existing = await readFile(to);
  } catch {
    return false;
  }
  return existing.equals(await readFile(from));
}

const run = promisify(execFile);

/** The branch of `source` whose uniform files are the manager's own. */
const MASTER = "master";

/**
 * Every version of `file` on `source`'s `master`, newest first — what has
 * reached master, not what `source`'s working tree or checked-out branch
 * holds, since a sync that merges by itself must not trust bytes that never
 * landed. A `source` that is not a git checkout at all keeps no history:
 * its working-tree copy is then the only version. A `source` that is one but
 * has no `master`, or none holding `file`, has none.
 */
async function mastersVersions(source: string, file: string): Promise<Buffer[]> {
  try {
    await run("git", ["-C", source, "rev-parse", "--git-dir"]);
  } catch {
    return [await readFile(path.join(source, file))];
  }
  let commits: string[];
  try {
    const { stdout } = await run("git", ["-C", source, "log", "--format=%H", MASTER, "--", file]);
    commits = stdout.split("\n").filter((commit) => commit !== "");
  } catch {
    return [];
  }
  const versions: Buffer[] = [];
  for (const commit of commits) {
    try {
      const { stdout } = await run("git", ["-C", source, "show", `${commit}:${file}`], {
        encoding: "buffer",
        maxBuffer: 16 * 1024 * 1024,
      });
      versions.push(stdout);
    } catch {
      // The commit that deleted the file has no version of it to show.
    }
  }
  return versions;
}

/**
 * Whether the latest change to `file` on `source`'s `master` first-parent line
 * was consented to: a merge commit whose body has a `Grant-Record:` trailer
 * line, or a commit with a single parent, which is the developer committing
 * directly. No history, no such commit or a path outside `UNIFORM_FILES` is
 * not.
 */
async function isVouchedFor(source: string, file: string): Promise<boolean> {
  if (!(UNIFORM_FILES as readonly string[]).includes(file)) {
    return false;
  }
  try {
    const { stdout } = await run("git", [
      "-C", source, "log", "--first-parent", "--max-count=1", "--format=%P%x00%B", MASTER, "--", file,
    ]);
    if (stdout.trim() === "") {
      return false;
    }
    const [parents = "", body = ""] = stdout.split("\0");
    if (parents.trim().split(/\s+/).length < 2) {
      return true;
    }
    return body.split("\n").some((line) => isMergeTrailer(line));
  } catch {
    return false;
  }
}
