import type {
  Checkout,
  Harness,
  InstallOptions,
  Scaffold,
  StandardsPreset,
  UniformComparison,
} from "../ports/index.ts";
import { PAGES_FILE, STANDARDS_FILE, UNIFORM_FILES, UnknownPreset } from "../ports/index.ts";

/** One scaffolding, as the command asked for it. */
export interface FakeInstall {
  directory: Checkout;
  instructions: string;
  standards: string;
  options: InstallOptions;
}

/**
 * Scaffolding in memory. Nothing is copied anywhere; the fake records what it
 * was asked to install, so a test can assert which checkout was scaffolded and
 * what the generated instructions said, without a filesystem.
 *
 * The uniform files it claims to install are a stand-in list, not the real
 * payload: which files those are is the adapter's fact, and is asserted there.
 */
export class FakeHarness implements Harness {
  static readonly UNIFORM_FILES = ["docs/agents/issue-tracker.md"];
  static readonly INSTRUCTIONS_FILE = "AGENTS.md";
  static readonly STANDARDS_FILE = STANDARDS_FILE;

  /** Every install asked for, in order. */
  readonly installs: FakeInstall[] = [];

  /**
   * The paths the next install reports as having replaced a file the project
   * already had, which is what scaffolding a repo that predates the manager
   * looks like.
   */
  overwrites: string[] = [];

  /** Every checkout `sync` was asked to bring in step, in order. */
  readonly syncs: Checkout[] = [];

  /**
   * What the next `sync` reports as changed, and copies. None, unless a test
   * says otherwise — the same default a checkout already in step would read
   * as.
   */
  changed: string[] = [];

  /**
   * What `compareUniform` answers, by content. `"different"` for any content
   * a test has not placed here.
   */
  readonly comparisons = new Map<string, UniformComparison>();

  /** The uniform files `unvouchedUniform` reports as not consented to; every other file is vouched for. */
  readonly unvouched = new Set<string>();

  /** The files each `unvouchedUniform` call was asked about, in call order. */
  readonly vouchAsked: string[][] = [];

  /** The presets the fake knows, by name; the text is a stand-in for the file. */
  static readonly PRESETS = ["typescript"];

  /** Every preset name `standards` was asked for, in order; undefined for the stub. */
  readonly standardsAsked: (string | undefined)[] = [];

  async standards(preset?: StandardsPreset): Promise<string> {
    this.standardsAsked.push(preset);
    if (preset === undefined) {
      return "stub standards";
    }
    if (!FakeHarness.PRESETS.includes(preset)) {
      throw new UnknownPreset(preset, FakeHarness.PRESETS);
    }
    return `${preset} standards`;
  }

  readonly #deployingCheckouts = new Set<Checkout>();

  /** Marks the checkout as carrying a workflow that deploys to Pages. */
  deploysToPagesIn(directory: Checkout): void {
    this.#deployingCheckouts.add(directory);
  }

  async deploysToPages(directory: Checkout): Promise<boolean> {
    return this.#deployingCheckouts.has(directory);
  }

  async install(
    directory: Checkout,
    instructions: string,
    standards: string,
    options: InstallOptions = {},
  ): Promise<Scaffold> {
    this.installs.push({ directory, instructions, standards, options });
    if (options.pages === true) {
      this.#deployingCheckouts.add(directory);
    }
    return {
      paths: [
        ...FakeHarness.UNIFORM_FILES,
        FakeHarness.INSTRUCTIONS_FILE,
        FakeHarness.STANDARDS_FILE,
        ...(options.pages === true ? [PAGES_FILE] : []),
      ],
      overwritten: [...this.overwrites],
    };
  }

  async sync(directory: Checkout): Promise<string[]> {
    this.syncs.push(directory);
    return [...this.changed];
  }

  async compareUniform(file: string, content: string): Promise<UniformComparison> {
    if (!(UNIFORM_FILES as readonly string[]).includes(file)) {
      return "different";
    }
    return this.comparisons.get(content) ?? "different";
  }

  async unvouchedUniform(files: string[]): Promise<string[]> {
    this.vouchAsked.push([...files]);
    return files.filter((file) => this.unvouched.has(file));
  }
}
