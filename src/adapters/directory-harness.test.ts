import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { Checkout } from "../ports/index.ts";
import { CI_FILE, PAGES_FILE, STANDARDS_FILE, UNIFORM_FILES, checkout, standardsPreset } from "../ports/index.ts";
import { NAMES_THE_MANAGER } from "../testing/names-the-manager.ts";
import { directoryHarness } from "./directory-harness.ts";
import { MANAGER_HOME } from "./manager-home.ts";

const INSTRUCTIONS = "# pilot\n\nA flight log that files itself.\n";
const STANDARDS = "# Project standards\n\nMine.\n";

/** An empty project checkout, as a fresh clone would be. */
async function emptyCheckout(): Promise<Checkout> {
  return checkout(await mkdtemp(path.join(tmpdir(), "new-project-")));
}

async function contentsOf(directory: string, file: string): Promise<string> {
  return readFile(path.join(directory, file), "utf8");
}

describe("scaffolding the harness into a project", () => {
  it("copies every uniform file verbatim", async () => {
    const directory = await emptyCheckout();

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    for (const file of UNIFORM_FILES) {
      assert.equal(
        await contentsOf(directory, file),
        await contentsOf(MANAGER_HOME, file),
        `${file} was not copied verbatim`,
      );
    }
  });

  it("writes the project's own agent instructions alongside them", async () => {
    const directory = await emptyCheckout();

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.equal(await contentsOf(directory, "AGENTS.md"), INSTRUCTIONS);
  });

  it("reports every path it wrote, relative to the checkout", async () => {
    const directory = await emptyCheckout();

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.deepEqual(scaffold.paths, [
      ...UNIFORM_FILES,
      "AGENTS.md",
      STANDARDS_FILE,
      CI_FILE,
    ]);
  });

  it("reports nothing overwritten in a checkout that had none of it", async () => {
    const directory = await emptyCheckout();

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.deepEqual(scaffold.overwritten, []);
  });

  it("names the project's own files it replaced, so a review can see it", async () => {
    const directory = await emptyCheckout();
    const theirs = UNIFORM_FILES[0] ?? "";
    await mkdir(path.join(directory, "docs", "agents"), { recursive: true });
    await writeFile(path.join(directory, theirs), "# ours, from before\n");

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.deepEqual(scaffold.overwritten, [theirs]);
  });

  it("leaves instructions a project already wrote for itself alone", async () => {
    const directory = await emptyCheckout();
    await writeFile(path.join(directory, "AGENTS.md"), "# mine\n");

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.equal(await contentsOf(directory, "AGENTS.md"), "# mine\n");
    assert.deepEqual(scaffold.paths, [
      ...UNIFORM_FILES,
      STANDARDS_FILE,
      CI_FILE,
    ]);
    assert.ok(!scaffold.overwritten.includes("AGENTS.md"));
  });

  it("scaffolds a CI workflow that runs on pull requests", async () => {
    const directory = await emptyCheckout();

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.match(await contentsOf(directory, CI_FILE), /^on:\n {2}pull_request:/m);
  });

  it("leaves a CI workflow the project already has alone", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, ".github", "workflows"), { recursive: true });
    await writeFile(path.join(directory, CI_FILE), "mine\n");

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.equal(await contentsOf(directory, CI_FILE), "mine\n");
    assert.ok(!scaffold.paths.includes(CI_FILE));
    assert.ok(!scaffold.overwritten.includes(CI_FILE));
  });

  it("guards every npm step on a package.json, so a project with nothing to check goes green", async () => {
    const directory = await emptyCheckout();

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    const steps = (await contentsOf(directory, CI_FILE)).split("\n      - ").slice(1);
    const npm = steps.filter((step) => /npm|setup-node/.test(step));
    assert.ok(npm.length > 0);
    for (const step of npm) {
      assert.match(step, /if: hashFiles\('package\.json'\) != ''/);
    }
  });

  it("scaffolds no second CI workflow into a project that has one under another name", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, ".github", "workflows"), { recursive: true });
    await writeFile(path.join(directory, ".github/workflows/test.yml"), "mine\n");

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.ok(!scaffold.paths.includes(CI_FILE));
  });

  it("writes the standards it is given as docs/project-standards.md", async () => {
    const directory = await emptyCheckout();

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.equal(await contentsOf(directory, STANDARDS_FILE), STANDARDS);
  });

  it("leaves a standards file the project already has alone", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, "docs"), { recursive: true });
    await writeFile(path.join(directory, STANDARDS_FILE), "# mine\n");

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.equal(await contentsOf(directory, STANDARDS_FILE), "# mine\n");
    assert.ok(!scaffold.paths.includes(STANDARDS_FILE));
    assert.ok(!scaffold.overwritten.includes(STANDARDS_FILE));
  });

  it("does not sync the standards file, nor count it uniform", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, "docs"), { recursive: true });
    await writeFile(path.join(directory, STANDARDS_FILE), "# mine\n");

    const changed = await directoryHarness().sync(directory);

    assert.equal(await contentsOf(directory, STANDARDS_FILE), "# mine\n");
    assert.ok(!changed.includes(STANDARDS_FILE));
    assert.ok(!(UNIFORM_FILES as readonly string[]).includes(STANDARDS_FILE));
  });

  it("replaces uniform files that have drifted, since uniform is the point", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, "docs", "agents"), { recursive: true });
    await writeFile(path.join(directory, UNIFORM_FILES[0] ?? ""), "stale\n");

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.notEqual(await contentsOf(directory, UNIFORM_FILES[0] ?? ""), "stale\n");
  });

  it("installs nothing that points back at the manager", async () => {
    const directory = await emptyCheckout();

    const { paths } = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    for (const file of paths) {
      assert.doesNotMatch(
        await contentsOf(directory, file),
        NAMES_THE_MANAGER,
        `${file} refers back to the manager`,
      );
    }
  });

  it("fails naming the file when the harness source is not there", async () => {
    const harness = directoryHarness(await emptyCheckout());

    await assert.rejects(
      harness.install(await emptyCheckout(), INSTRUCTIONS, STANDARDS),
      new RegExp(UNIFORM_FILES[0]?.replaceAll(".", "\\.") ?? ""),
    );
  });
});

describe("syncing a project's uniform files with the manager's", () => {
  it("reports every uniform file as changed in a checkout that had none of it", async () => {
    const directory = await emptyCheckout();

    const changed = await directoryHarness().sync(directory);

    assert.deepEqual(changed, [...UNIFORM_FILES]);
    for (const file of UNIFORM_FILES) {
      assert.equal(
        await contentsOf(directory, file),
        await contentsOf(MANAGER_HOME, file),
        `${file} was not copied verbatim`,
      );
    }
  });

  it("reports nothing changed, and touches nothing, once a checkout already matches", async () => {
    const directory = await emptyCheckout();
    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    const changed = await directoryHarness().sync(directory);

    assert.deepEqual(changed, []);
  });

  it("replaces and reports only the uniform files that had drifted, leaving the rest untouched", async () => {
    const directory = await emptyCheckout();
    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);
    const stale = UNIFORM_FILES[0] ?? "";
    await writeFile(path.join(directory, stale), "stale\n");

    const changed = await directoryHarness().sync(directory);

    assert.deepEqual(changed, [stale]);
    assert.equal(await contentsOf(directory, stale), await contentsOf(MANAGER_HOME, stale));
  });

  it("never touches the agent instructions", async () => {
    const directory = await emptyCheckout();
    await writeFile(path.join(directory, "AGENTS.md"), "# mine\n");

    await directoryHarness().sync(directory);

    assert.equal(await contentsOf(directory, "AGENTS.md"), "# mine\n");
  });
});

describe("comparing a project's copy of a uniform file with the manager's", () => {
  const FILE = UNIFORM_FILES[0];

  /** A source checkout whose one uniform file went from `first` to `second`. */
  async function sourceWithHistory(first: string, second: string): Promise<string> {
    const source = await mkdtemp(path.join(tmpdir(), "harness-source-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    git("init", "--quiet", "--initial-branch", "master");
    await mkdir(path.join(source, path.dirname(FILE)), { recursive: true });
    await writeFile(path.join(source, FILE), first);
    git("add", "--all");
    git("commit", "--quiet", "--message", "first");
    await writeFile(path.join(source, FILE), second);
    git("commit", "--quiet", "--all", "--message", "second");
    return source;
  }

  it("reads the current copy as current", async () => {
    const harness = directoryHarness(await sourceWithHistory("old\n", "new\n"));

    assert.equal(await harness.compareUniform(FILE, "new\n"), "current");
  });

  it("reads a version the manager held before as earlier", async () => {
    const harness = directoryHarness(await sourceWithHistory("old\n", "new\n"));

    assert.equal(await harness.compareUniform(FILE, "old\n"), "earlier");
  });

  it("reads a copy only the working tree holds as different, not current", async () => {
    const source = await sourceWithHistory("old\n", "new\n");
    await writeFile(path.join(source, FILE), "uncommitted\n");
    const harness = directoryHarness(source);

    assert.equal(await harness.compareUniform(FILE, "uncommitted\n"), "different");
  });

  it("reads a copy only another branch holds as different, not current", async () => {
    const source = await sourceWithHistory("old\n", "new\n");
    execFileSync("git", ["-C", source, "checkout", "--quiet", "-b", "feature"]);
    await writeFile(path.join(source, FILE), "on a branch\n");
    execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--all", "--message", "third"]);
    const harness = directoryHarness(source);

    assert.equal(await harness.compareUniform(FILE, "on a branch\n"), "different");
    assert.equal(await harness.compareUniform(FILE, "new\n"), "current");
  });

  it("reads anything else as different", async () => {
    const harness = directoryHarness(await sourceWithHistory("old\n", "new\n"));

    assert.equal(await harness.compareUniform(FILE, "edited\n"), "different");
  });

  it("reads a file that is not a uniform file as different, whatever it holds", async () => {
    const harness = directoryHarness(await sourceWithHistory("old\n", "new\n"));

    assert.equal(await harness.compareUniform("README.md", "new\n"), "different");
  });
});

describe("the standards a new project starts with", () => {
  it("is a stub pointing at the uniform rules when no preset is asked for", async () => {
    const text = await directoryHarness().standards();

    assert.equal(text.split("\n")[0], "# Project standards");
    assert.match(text, /no rules beyond the uniform ones in `docs\/agents\/coding-standards\.md`/);
    assert.doesNotMatch(text, /^## /m);
  });

  it("is the typescript preset's text when asked for it", async () => {
    const text = await directoryHarness().standards(standardsPreset("typescript"));

    assert.equal(text, await contentsOf(MANAGER_HOME, "docs/project-standards-presets/typescript.md"));
    assert.match(text, /^# Project standards\n\n## Brand your primitives\n/);
  });

  it("fails naming the presets that exist for a name with no file", async () => {
    await assert.rejects(directoryHarness().standards(standardsPreset("cobol")), /"cobol".*typescript/);
  });

  it("fails naming that there are none when the manager has no presets directory", async () => {
    await assert.rejects(
      directoryHarness(await emptyCheckout()).standards(standardsPreset("typescript")),
      /no presets/,
    );
  });

  it("names no manager in any preset", async () => {
    const presets = path.join(MANAGER_HOME, "docs/project-standards-presets");
    for (const file of await readdir(presets)) {
      assert.doesNotMatch(
        await readFile(path.join(presets, file), "utf8"),
        NAMES_THE_MANAGER,
        `${file} refers back to the manager`,
      );
    }
  });
});

describe("telling whether a checkout deploys to Pages", () => {
  async function checkoutWith(file?: string, text = ""): Promise<Checkout> {
    const directory = await emptyCheckout();
    if (file !== undefined) {
      await mkdir(path.join(directory, ".github", "workflows"), { recursive: true });
      await writeFile(path.join(directory, ".github", "workflows", file), text);
    }
    return directory;
  }

  it("is true for a workflow using actions/deploy-pages", async () => {
    const directory = await checkoutWith("pages.yml", "steps:\n  - uses: actions/deploy-pages@v4\n");

    assert.equal(await directoryHarness().deploysToPages(directory), true);
  });

  it("is false for a workflow that does not", async () => {
    const directory = await checkoutWith("ci.yml", "steps:\n  - run: npm test\n");

    assert.equal(await directoryHarness().deploysToPages(directory), false);
  });

  it("is false for a checkout with no workflows", async () => {
    assert.equal(await directoryHarness().deploysToPages(await checkoutWith()), false);
  });
});

describe("scaffolding a Pages deploy workflow", () => {
  it("writes one that builds and deploys dist/ when asked for pages", async () => {
    const directory = await emptyCheckout();

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS, {
      pages: true,
    });

    const workflow = await contentsOf(directory, PAGES_FILE);
    assert.match(workflow, /uses: actions\/deploy-pages@/);
    assert.match(workflow, /run: npm run build/);
    assert.match(workflow, /path: dist/);
    assert.match(workflow, /url: \$\{\{ steps\.deployment\.outputs\.page_url \}\}/);
    assert.ok(scaffold.paths.includes(PAGES_FILE));
    assert.equal(await directoryHarness().deploysToPages(directory), true);
  });

  it("guards every step after checkout on a package.json, so a push of the bare scaffold stays green", async () => {
    const directory = await emptyCheckout();

    await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS, { pages: true });

    const workflow = await contentsOf(directory, PAGES_FILE);
    const steps = workflow.split("\n      - ").slice(1);
    assert.equal(steps.length, 7);
    assert.match(steps[0] ?? "", /^uses: actions\/checkout@/);
    for (const step of steps.slice(1)) {
      assert.match(step, /^if: hashFiles\('package\.json'\) != ''/);
    }
  });

  it("refuses, rather than skipping silently, a pages.yml that does not deploy", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, ".github", "workflows"), { recursive: true });
    await writeFile(path.join(directory, PAGES_FILE), "name: mine\n");

    await assert.rejects(
      directoryHarness().install(directory, INSTRUCTIONS, STANDARDS, { pages: true }),
      /already exists/,
    );
  });

  it("writes none without pages", async () => {
    const directory = await emptyCheckout();

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS);

    assert.ok(!scaffold.paths.includes(PAGES_FILE));
    assert.equal(await directoryHarness().deploysToPages(directory), false);
  });

  it("leaves a checkout that already deploys to Pages with the workflow it has", async () => {
    const directory = await emptyCheckout();
    await mkdir(path.join(directory, ".github", "workflows"), { recursive: true });
    await writeFile(
      path.join(directory, ".github", "workflows", "site.yml"),
      "steps:\n  - uses: actions/deploy-pages@v4\n",
    );

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS, {
      pages: true,
    });

    assert.ok(!scaffold.paths.includes(PAGES_FILE));
  });

  it("still gives a project with no CI its CI workflow", async () => {
    const directory = await emptyCheckout();

    const scaffold = await directoryHarness().install(directory, INSTRUCTIONS, STANDARDS, {
      pages: true,
    });

    assert.ok(scaffold.paths.includes(CI_FILE));
  });
});

describe("which uniform files the developer consented to on the manager", () => {
  const FILE = UNIFORM_FILES[0];

  /** A source whose `FILE` was last changed on master by a merge with `body`, or by a direct commit when undefined. */
  async function sourceChangedBy(body: string | undefined): Promise<string> {
    const source = await mkdtemp(path.join(tmpdir(), "harness-source-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    git("init", "--quiet", "--initial-branch", "master");
    await mkdir(path.join(source, path.dirname(FILE)), { recursive: true });
    await writeFile(path.join(source, FILE), "old\n");
    git("add", "--all");
    git("commit", "--quiet", "--message", "first");
    if (body === undefined) {
      await writeFile(path.join(source, FILE), "new\n");
      git("commit", "--quiet", "--all", "--message", "direct");
      return source;
    }
    git("checkout", "--quiet", "-b", "work");
    await writeFile(path.join(source, FILE), "new\n");
    git("commit", "--quiet", "--all", "--message", "work");
    git("checkout", "--quiet", "master");
    git("merge", "--quiet", "--no-ff", "--message", body, "work");
    return source;
  }

  it("vouches for a file a merge with a Grant-Record trailer changed", async () => {
    const source = await sourceChangedBy("Merge work\n\nGrant-Record: o/r#7");
    assert.deepEqual(await directoryHarness(source).unvouchedUniform([FILE]), []);
  });

  it("vouches for a file the developer committed directly", async () => {
    const source = await sourceChangedBy(undefined);
    assert.deepEqual(await directoryHarness(source).unvouchedUniform([FILE]), []);
  });

  it("does not vouch for a file a merge without the trailer changed", async () => {
    const source = await sourceChangedBy("Merge work");
    assert.deepEqual(await directoryHarness(source).unvouchedUniform([FILE]), [FILE]);
  });

  it("does not vouch for a file when the source has no master", async () => {
    const source = await mkdtemp(path.join(tmpdir(), "harness-source-"));
    execFileSync("git", ["-C", source, "init", "--quiet", "--initial-branch", "trunk"]);
    assert.deepEqual(await directoryHarness(source).unvouchedUniform([FILE]), [FILE]);
  });

  it("does not vouch for a file when the source is not a git directory", async () => {
    const source = await mkdtemp(path.join(tmpdir(), "harness-source-"));
    assert.deepEqual(await directoryHarness(source).unvouchedUniform([FILE]), [FILE]);
  });

  it("does not vouch for a path outside the uniform files", async () => {
    const source = await sourceChangedBy(undefined);
    assert.deepEqual(await directoryHarness(source).unvouchedUniform(["README.md"]), ["README.md"]);
  });
});
