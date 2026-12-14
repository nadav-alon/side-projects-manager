import {
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import type {
  AppName,
  Budget,
  PullRequestKindKey,
  Day,
  ExitCode,
  InvocationClosing,
  InvocationOutcome,
  InvocationRecord,
  IssueNumber,
  IssueReference,
  IssueUrl,
  Journal,
  JournaledFreedEntry,
  JournaledProject,
  JournaledSummaryFailure,
  KeptSummaryPath,
  ModelDefault,
  ModelDefaults,
  ModelName,
  OpenInvocation,
  ProcessId,
  ProjectCredential,
  ProjectState,
  PullRequestUrl,
  ReadOnlyMount,
  RecordedDiscovery,
  RegisteredProject,
  RepoSlug,
  RunCost,
  RunInProgress,
  RunProgress,
  GrantRecord,
  PendingMerge,
  PendingReady,
  RunSpan,
  Salvage,
  Size,
  SpendCeiling,
  State,
  Store,
  TicketKind,
  TokenCount,
  WorkedTicket,
  WorkedToday,
} from "../ports/index.ts";
import {
  isAppName,
  isProjectCredential,
  RESERVED_CREDENTIAL_NAMES,
  PULL_REQUEST_KIND_KEYS,
  REGISTRY_FILE,
  DEFAULT_BUDGET,
  DISCOVERY_KINDS,
  GRANT_LABELS,
  INVOCATION_OUTCOMES,
  trimJournal,
  KEPT_SUMMARY_LIMIT,
  MODEL_NAME_SHAPE,
  SIZES,
  TICKET_KINDS,
  exitCode,
  RESERVED_CONTAINER_PATHS,
  isContainerPath,
  isHostPath,
  findInvocationRecord,
  isBranch,
  isDay,
  isDiscoveryKind,
  isExitCode,
  isGrantLabel,
  isInvocationOutcome,
  isIssueNumber,
  isIssueUrl,
  isIterationLimit,
  isKeptSummaryPath,
  EFFORT_LEVELS,
  isEffortLevel,
  isModelName,
  isPriority,
  isProcessId,
  isPullRequestUrl,
  isRepoSlug,
  isSize,
  isTicketKind,
  isTranscriptDirectory,
  keptSummaryPath,
  isReserveFraction,
  isTokenCount,
  isUsd,
  spendCeilingFor,
  ticketKey,
} from "../ports/index.ts";
import { expectField } from "./expect-field.ts";
import { MANAGER_HOME } from "./manager-home.ts";
import { errorMessage } from "../error-message.ts";
import { summaryFileName } from "../summary.ts";

/**
 * Where the trigger's cron line (scripts/install-triggers.sh) leaves git's
 * stderr when its self-update pull fails, and where the loop moves it once the
 * summary has named it. The cron line writes the first only while the second
 * is absent, and clears both on a pull that succeeds, so one failing streak
 * is announced once.
 */
export const SELF_UPDATE_FAILURE_FILE = "self-update-failure.txt";
export const SELF_UPDATE_FAILURE_ANNOUNCED_FILE = "self-update-failure.announced";

const BUDGET_FILE = "budget.json";
const STATE_FILE = "state.json";
const MODELS_FILE = "models.json";
const JOURNAL_FILE = "journal.json";
const RECORDED_DISCOVERIES_FILE = "recorded-discoveries.json";

/**
 * The registry, budget, model defaults, state and journal documents as JSON
 * files under `home`.
 *
 * All five are optional on disk. A machine with no registry has nothing
 * registered, a machine with no budget runs under the default one, a machine
 * with no model defaults runs every kind on the image's model, a machine
 * with no state has worked nothing yet, and a machine with no journal has
 * never had an invocation recorded; none is an error, so the loop
 * runs on a clean checkout. A document that exists but cannot be read as what
 * it claims to be is an error, because silently ignoring a typo in the
 * registry would silently stop working a project — and silently ignoring one
 * in the budget would spend the reserve the developer thought they had set.
 *
 * The budget is its own document rather than a section of the registry
 * because the new-project command rewrites the registry, and a budget living
 * there would be rewritten out of existence by a command that has no business
 * touching it. The journal is its own document rather than a section of the
 * state for the same reason state is its own document rather than a section
 * of the registry: a different author (here, none — both are machine-written,
 * but at a different rate) and a different shape, append-only and keyed by
 * time rather than rewritten wholesale and keyed by project.
 */
export function documentStore(home: string = MANAGER_HOME): Store {
  const registryFile = path.join(home, REGISTRY_FILE);
  const budgetFile = path.join(home, BUDGET_FILE);
  const stateFile = path.join(home, STATE_FILE);
  const modelsFile = path.join(home, MODELS_FILE);
  const journalFile = path.join(home, JOURNAL_FILE);
  const recordedDiscoveriesFile = path.join(home, RECORDED_DISCOVERIES_FILE);
  const readRecordedDiscoveries = async (): Promise<RecordedDiscovery[]> =>
    parseRecordedDiscoveries(await readDocument(recordedDiscoveriesFile), recordedDiscoveriesFile);
  // Every read-modify-write of the recorded discoveries is chained onto this,
  // so overlapping calls never read the same document and overwrite each other.
  let recordingDiscoveries: Promise<unknown> = Promise.resolve();
  const changeRecordedDiscoveries = (
    change: (kept: RecordedDiscovery[]) => readonly RecordedDiscovery[],
  ): Promise<number> => {
    const write = async (): Promise<number> => {
      const kept = await readRecordedDiscoveries();
      const changed = change(kept);
      await writeDocument(home, recordedDiscoveriesFile, formatRecordedDiscoveries(changed));
      return kept.length - changed.length;
    };
    const written = recordingDiscoveries.then(write, write);
    recordingDiscoveries = written.catch(() => undefined);
    return written;
  };

  return {
    async loadRegistry(): Promise<RegisteredProject[]> {
      return parseRegistry(await readDocument(registryFile), registryFile);
    },

    async saveRegistry(projects: RegisteredProject[]): Promise<void> {
      await writeDocument(home, registryFile, formatRegistry(projects));
    },

    async loadBudget(): Promise<Budget> {
      return parseBudget(await readDocument(budgetFile), budgetFile);
    },

    async loadModelDefaults(): Promise<ModelDefaults> {
      return parseModelDefaults(await readDocument(modelsFile), modelsFile);
    },

    async loadState(): Promise<State> {
      return parseState(await readDocument(stateFile), stateFile);
    },

    async saveState(state: State): Promise<void> {
      await writeDocument(home, stateFile, formatState(state));
    },

    async openInvocation(opened: OpenInvocation): Promise<OpenInvocation> {
      const journal = await loadJournalDocument(journalFile);
      journal.records.push({ openedAt: opened.openedAt, process: opened.process });
      await writeJournal(home, journalFile, journal);
      return { ...opened };
    },

    async closeInvocation(
      opened: OpenInvocation,
      closing: InvocationClosing,
    ): Promise<void> {
      const journal = await loadJournalDocument(journalFile);
      const record = findInvocationRecord(journal.records, opened);
      if (record === undefined) {
        throw new Error(
          `${journalFile}: no invocation record opened at ${opened.openedAt.toISOString()} by process ${opened.process}.`,
        );
      }
      if (record.closedAt !== undefined) {
        throw new Error(
          `${journalFile}: the invocation record opened at ${opened.openedAt.toISOString()} by process ${opened.process} is already closed.`,
        );
      }
      // A run left on the record this late means its own clear never landed
      // — closing carries the record past caring, so it goes with it rather
      // than sitting stale on a record `status` no longer reads runs from.
      delete record.runs;
      Object.assign(record, closing);
      await writeJournal(home, journalFile, journal);
    },

    async loadJournal(): Promise<Journal> {
      return loadJournalDocument(journalFile);
    },

    async recordFreed(
      opened: OpenInvocation,
      freed: readonly JournaledFreedEntry[],
    ): Promise<void> {
      const journal = await loadJournalDocument(journalFile);
      const record = findInvocationRecord(journal.records, opened);
      if (record === undefined) {
        throw new Error(
          `${journalFile}: no invocation record opened at ${opened.openedAt.toISOString()} by process ${opened.process}.`,
        );
      }
      record.freed = freed.map(({ repo, number }) => ({ repo, number }));
      await writeJournal(home, journalFile, journal);
    },

    async recordRunStarted(
      opened: OpenInvocation,
      run: RunInProgress,
    ): Promise<void> {
      const journal = await loadJournalDocument(journalFile);
      const record = findInvocationRecord(journal.records, opened);
      if (record === undefined) {
        throw new Error(
          `${journalFile}: no invocation record opened at ${opened.openedAt.toISOString()} by process ${opened.process}.`,
        );
      }
      record.runs = [...(record.runs ?? []), run];
      await writeJournal(home, journalFile, journal);
    },

    async recordRunProgress(
      opened: OpenInvocation,
      repo: RepoSlug,
      number: IssueNumber,
      progress: RunProgress,
    ): Promise<void> {
      const journal = await loadJournalDocument(journalFile);
      const record = findInvocationRecord(journal.records, opened);
      const run = record?.runs?.find((candidate) => candidate.repo === repo && candidate.number === number);
      if (run === undefined) {
        return;
      }
      run.progress = progress;
      await writeJournal(home, journalFile, journal);
    },

    async recordRunEnded(
      opened: OpenInvocation,
      repo: RepoSlug,
      number: IssueNumber,
    ): Promise<void> {
      const journal = await loadJournalDocument(journalFile);
      const record = findInvocationRecord(journal.records, opened);
      if (record === undefined || record.runs === undefined) {
        return;
      }
      record.runs = record.runs.filter(
        (run) => run.repo !== repo || run.number !== number,
      );
      await writeJournal(home, journalFile, journal);
    },

    async keepSummary(startedAt: Date, body: string): Promise<KeptSummaryPath> {
      const file = path.join(home, summaryFileName(startedAt));
      // A fixed pending name, unlike `writeDocument`'s: the target name is
      // timestamped rather than one of a handful of fixed document names, so
      // deriving the pending name from it would make every kept summary's
      // pending file a different, unpredictable path.
      const pending = path.join(home, "summary.txt.pending");
      await mkdir(home, { recursive: true });
      await writeFile(pending, body, "utf8");
      await rename(pending, file);
      await trimKeptSummaries(home);
      return keptSummaryPath(file);
    },

    async loadSelfUpdateFailure(): Promise<string | undefined> {
      return readOptionalText(path.join(home, SELF_UPDATE_FAILURE_FILE));
    },

    async markSelfUpdateFailureAnnounced(failure: string): Promise<void> {
      const file = path.join(home, SELF_UPDATE_FAILURE_FILE);
      if ((await readOptionalText(file)) !== failure) {
        return;
      }
      try {
        await rename(file, path.join(home, SELF_UPDATE_FAILURE_ANNOUNCED_FILE));
      } catch (error: unknown) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    },

    async loadRecordedDiscoveries(): Promise<RecordedDiscovery[]> {
      return readRecordedDiscoveries();
    },

    async recordDiscoveries(discoveries: readonly RecordedDiscovery[]): Promise<void> {
      await changeRecordedDiscoveries((kept) => [...kept, ...discoveries]);
    },

    dropDiscoveries(tickets: readonly IssueReference[]): Promise<number> {
      return changeRecordedDiscoveries((kept) =>
        kept.filter(
          (discovery) => !tickets.some((ticket) => ticketKey(ticket) === ticketKey(discovery)),
        ),
      );
    },
  };
}

/** Keeps at most `KEPT_SUMMARY_LIMIT` kept summaries in `home`, oldest deleted first. */
async function trimKeptSummaries(home: string): Promise<void> {
  const kept = (await readdir(home))
    .filter((entry) => /^summary-.*\.txt$/.test(entry))
    .sort();
  const excess = kept.slice(0, Math.max(0, kept.length - KEPT_SUMMARY_LIMIT));
  await Promise.all(excess.map((entry) => unlink(path.join(home, entry))));
}

async function loadJournalDocument(journalFile: string): Promise<Journal> {
  return parseJournal(await readDocument(journalFile), journalFile);
}

/** Trims with `trimJournal` before writing — every write, not only when it overflows. */
async function writeJournal(
  home: string,
  journalFile: string,
  journal: Journal,
): Promise<void> {
  const trimmed: Journal = {
    records: trimJournal(journal.records),
  };
  await writeDocument(home, journalFile, formatJournal(trimmed));
}

async function writeDocument(
  home: string,
  file: string,
  contents: string,
): Promise<void> {
  await mkdir(home, { recursive: true });
  // Written beside the document and renamed over it, so a write interrupted
  // part way leaves the previous document intact rather than half a file.
  const pending = `${file}.pending`;
  await writeFile(pending, contents, "utf8");
  await rename(pending, file);
}

/** The document's parsed contents, or undefined if it is absent or empty. */
async function readDocument(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }

  if (text.trim() === "") {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${errorMessage(error)}`);
  }
}

async function readOptionalText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error: unknown) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && error.code === "ENOENT"
  );
}

/**
 * `{ "projects": [{ "repo": "owner/repo", "paused": true, "turbo": true, "priority": 1, "manager": true, "ui": true, "apps": ["catalogue", "recipes"] }] }`
 *
 * `paused`, `turbo`, `priority`, `manager`, `ui` and `apps` are optional: a project
 * is registered active, without standing consent to apply its own reviews,
 * without an explicit priority, not the manager's own repo, without a UI and
 * as a single app, unless the developer says otherwise.
 */
function parseRegistry(
  document: unknown,
  file: string,
): RegisteredProject[] {
  if (document === undefined) {
    return [];
  }
  const projects = fieldOf(document, "projects", file);
  if (projects === undefined) {
    return [];
  }
  if (!Array.isArray(projects)) {
    throw new Error(`${file}: "projects" must be a list of projects.`);
  }

  const registered = new Set<string>();
  return projects.map((entry, index) => {
    const where = `${file}: project ${index + 1}`;
    const repo = repoSlugField(entry, where);
    // State is keyed by slug, so a project listed twice would be considered
    // twice and share one last-worked entry with itself.
    if (registered.has(repo)) {
      throw new Error(`${where}: ${repo} is already registered.`);
    }
    registered.add(repo);

    const paused = fieldOf(entry, "paused", where) ?? false;
    if (typeof paused !== "boolean") {
      throw new Error(`${where}: "paused" must be true or false.`);
    }

    const turbo = fieldOf(entry, "turbo", where) ?? false;
    if (typeof turbo !== "boolean") {
      throw new Error(`${where}: "turbo" must be true or false.`);
    }

    const manager = fieldOf(entry, "manager", where);
    if (manager !== undefined && manager !== true) {
      throw new Error(`${where}: "manager" must be true, or omitted.`);
    }

    const ui = fieldOf(entry, "ui", where);
    if (ui !== undefined && ui !== true) {
      throw new Error(`${where}: "ui" must be true, or omitted.`);
    }

    const mounts = mountsField(entry, where);
    const apps = appsField(entry, where);
    const credential = credentialField(entry, where);
    const extras = {
      ...(credential !== undefined && { credential }),
      ...(apps !== undefined && { apps }),
      ...(manager === true && { manager: true as const }),
      ...(ui === true && { ui: true as const }),
      ...(mounts !== undefined && { mounts }),
    };

    const priority = fieldOf(entry, "priority", where);
    if (priority === undefined) {
      return { repo, paused, turbo, ...extras };
    }
    if (typeof priority !== "number" || !isPriority(priority)) {
      throw new Error(
        `${where}: "priority" must be a whole number of 1 or more: ${JSON.stringify(priority)}`,
      );
    }
    return { repo, paused, turbo, priority, ...extras };
  });
}

/**
 * `"apps": ["catalogue", "recipes"]`: the names of a monorepo's apps. Undefined
 * when omitted or empty.
 */
function appsField(entry: unknown, where: string): AppName[] | undefined {
  const apps = fieldOf(entry, "apps", where);
  if (apps === undefined) {
    return undefined;
  }
  const names = Array.isArray(apps)
    ? apps.flatMap((app) => (typeof app === "string" && isAppName(app) ? [app] : []))
    : [];
  if (!Array.isArray(apps) || names.length !== apps.length) {
    throw new Error(`${where}: "apps" must be a list of app folder names.`);
  }
  return names.length === 0 ? undefined : names;
}

/**
 * `"credential": "GH_TOKEN_HOUSEHOLD"`: the name of the variable, in the
 * manager's environment, holding the token this project's runs carry. Never
 * the token itself.
 */
function credentialField(entry: unknown, where: string): ProjectCredential | undefined {
  const credential = fieldOf(entry, "credential", where);
  if (credential === undefined) {
    return undefined;
  }
  if (typeof credential !== "string" || !isProjectCredential(credential)) {
    throw new Error(
      `${where}: "credential" must be the upper-case name of an environment variable holding the token, other than ${new Intl.ListFormat("en").format(RESERVED_CREDENTIAL_NAMES)} — never the token itself.`,
    );
  }
  return credential;
}

/**
 * `"mounts": [{ "host": "/abs/dir", "container": "/abs/in/run" }]`: the host
 * directories the project's runs see read-only. Undefined when omitted or
 * empty. There is no way to ask for a writable one.
 */
function mountsField(entry: unknown, where: string): ReadOnlyMount[] | undefined {
  const mounts = fieldOf(entry, "mounts", where);
  if (mounts === undefined) {
    return undefined;
  }
  if (!Array.isArray(mounts)) {
    throw new Error(`${where}: "mounts" must be a list of mounts.`);
  }
  const parsed = mounts.map((mount, index): ReadOnlyMount => {
    const at = `${where}: mount ${index + 1}`;
    const host = fieldOf(mount, "host", at);
    if (typeof host !== "string" || !isHostPath(host)) {
      throw new Error(
        `${at}: "host" must be a normalised absolute path without ":": ${JSON.stringify(host)}`,
      );
    }
    const container = fieldOf(mount, "container", at);
    if (typeof container !== "string" || !isContainerPath(container)) {
      throw new Error(
        `${at}: "container" must be a normalised absolute path other than "/", without ":", and at or under none of ${RESERVED_CONTAINER_PATHS.join(", ")}: ${JSON.stringify(container)}`,
      );
    }
    return { host, container };
  });
  return parsed.length === 0 ? undefined : parsed;
}

/**
 * `{ "fiveHourAllowance": 15000000, "weeklyAllowance": 150000000,
 *    "reserveFraction": 0.5, "fiveHourReserveFraction": 0, "spendCeiling": 10,
 *    "sizes": { "S": 150000 }, "kinds": { "rebase": 100000 },
 *    "unsizedCountsAs": "M" }`
 *
 * Every field is optional and falls back to `DEFAULT_BUDGET` — bar
 * `observedResetAt`, which has no default because a boundary nobody has seen
 * is one the ledger must go on inferring. A developer who only wants to move
 * the reserve writes one line. A field that is present
 * but not a usable value is an error rather than a fallback, and so is a field
 * that is not one of these: a reserve the developer believes they set and
 * the loop silently ignored is the one failure this whole gate exists to
 * prevent, and `"reserve"` for `"reserveFraction"` fails exactly that way.
 */
function parseBudget(document: unknown, file: string): Budget {
  if (document === undefined) {
    return DEFAULT_BUDGET;
  }
  rejectUnknownFields(document, BUDGET_FIELDS, "setting", file);

  return {
    fiveHourAllowance: numberField(
      fieldOf(document, "fiveHourAllowance", file),
      isAllowance,
      `${file}: "fiveHourAllowance" must be a whole number of tokens above 0`,
      DEFAULT_BUDGET.fiveHourAllowance,
    ),
    weeklyAllowance: numberField(
      fieldOf(document, "weeklyAllowance", file),
      isAllowance,
      `${file}: "weeklyAllowance" must be a whole number of tokens above 0`,
      DEFAULT_BUDGET.weeklyAllowance,
    ),
    reserveFraction: numberField(
      fieldOf(document, "reserveFraction", file),
      isReserveFraction,
      `${file}: "reserveFraction" must be at least 0 and less than 1`,
      DEFAULT_BUDGET.reserveFraction,
    ),
    fiveHourReserveFraction: numberField(
      fieldOf(document, "fiveHourReserveFraction", file),
      isReserveFraction,
      `${file}: "fiveHourReserveFraction" must be at least 0 and less than 1`,
      DEFAULT_BUDGET.fiveHourReserveFraction,
    ),
    spendCeiling: spendCeilingField(
      fieldOf(document, "spendCeiling", file),
      file,
    ),
    maxConcurrentIterations: numberField(
      fieldOf(document, "maxConcurrentIterations", file),
      isIterationLimit,
      `${file}: "maxConcurrentIterations" must be a whole number of 1 or more`,
      DEFAULT_BUDGET.maxConcurrentIterations,
    ),
    sizes: sizesField(fieldOf(document, "sizes", file), file),
    kinds: kindsField(fieldOf(document, "kinds", file), file),
    unsizedCountsAs: stringField(
      fieldOf(document, "unsizedCountsAs", file),
      isSize,
      `${file}: "unsizedCountsAs" must be one of ${SIZES.join(", ")}`,
      DEFAULT_BUDGET.unsizedCountsAs,
    ),
    ...observedResetField(fieldOf(document, "observedResetAt", file), file),
  };
}

/**
 * `10` or `{ "S": 3, "M": 5, "L": 10, "XL": 20 }`
 *
 * A number is one ceiling for every size. An object is per size, and every
 * size is optional and falls back to the flat default
 * `DEFAULT_BUDGET.spendCeiling` names for it, so a document raising just `L`
 * leaves the other three at that flat figure.
 */
function spendCeilingField(value: unknown, file: string): SpendCeiling {
  if (value === undefined) {
    return DEFAULT_BUDGET.spendCeiling;
  }
  if (typeof value === "number") {
    if (!isUsd(value)) {
      throw new Error(
        `${file}: "spendCeiling" must be a dollar amount above 0, or an object keyed by size (${SIZES.join(", ")}): ${JSON.stringify(value)}`,
      );
    }
    return value;
  }
  return perSizeField(
    value,
    file,
    "spendCeiling",
    isUsd,
    (size) => `${file}: "spendCeiling.${size}" must be a dollar amount above 0`,
    (size) => spendCeilingFor(size, DEFAULT_BUDGET.spendCeiling),
  );
}

/**
 * `{ "S": 50000, "M": 200000 }`
 *
 * Every size is optional and falls back to the default for that size alone,
 * so a document raising just `L` leaves the other three where they were.
 */
function sizesField(value: unknown, file: string): Record<Size, TokenCount> {
  if (value === undefined) {
    return DEFAULT_BUDGET.sizes;
  }
  return perSizeField(
    value,
    file,
    "sizes",
    isTokenCount,
    (size) => `${file}: "sizes.${size}" must be a whole number of tokens, 0 or more`,
    (size) => DEFAULT_BUDGET.sizes[size],
  );
}

/**
 * `{ "review": 250000, "applyReview": 450000, "rebase": 100000 }`
 *
 * Every kind is optional, and one the document omits has no figure of its
 * own: its tickets are charged by size instead, as `Budget.kinds` says.
 */
function kindsField(
  value: unknown,
  file: string,
): Partial<Record<PullRequestKindKey, TokenCount>> {
  if (value === undefined) {
    return DEFAULT_BUDGET.kinds;
  }
  rejectUnknownFields(value, PULL_REQUEST_KIND_KEYS, "kind", `${file}: "kinds"`);
  const tokensByKind: Partial<Record<PullRequestKindKey, TokenCount>> = {};
  for (const kind of PULL_REQUEST_KIND_KEYS) {
    const tokens = (value as Record<string, unknown>)[kind];
    if (tokens === undefined) {
      continue;
    }
    if (typeof tokens !== "number" || !isTokenCount(tokens)) {
      throw new Error(
        `${file}: "kinds.${kind}" must be a whole number of tokens, 0 or more: ${JSON.stringify(tokens)}`,
      );
    }
    tokensByKind[kind] = tokens;
  }
  return tokensByKind;
}

/**
 * A field keyed by size, each key optional and independently validated by
 * `is`, falling back to `fallback(size)` when that key is absent.
 * `spendCeilingField` and `sizesField` are the same shape once the guard, the
 * per-size message and the per-size fallback are parameters.
 */
function perSizeField<T extends number>(
  value: unknown,
  file: string,
  fieldName: string,
  is: (candidate: number) => candidate is T,
  message: (size: Size) => string,
  fallback: (size: Size) => T,
): Record<Size, T> {
  rejectUnknownFields(value, SIZES, "size", `${file}: "${fieldName}"`);
  return Object.fromEntries(
    SIZES.map((size) => [
      size,
      numberField(
        fieldOf(value, size, `${file}: "${fieldName}"`),
        is,
        message(size),
        fallback(size),
      ),
    ]),
  ) as Record<Size, T>;
}

/**
 * The observed reset, as an ISO 8601 instant — `"2026-09-12T08:00:00Z"`.
 *
 * Spread rather than assigned, so a budget that names no reset has no such
 * property at all instead of one holding `undefined`.
 *
 * A timestamp without a zone is refused rather than read as local time. The
 * developer copies this off a display showing their own clock and the loop
 * compares it against instants from the session logs, which are UTC; a naive
 * string would be believed to the hour and wrong by the offset, and a wrong
 * boundary is worse than the inference it replaced.
 */
function observedResetField(
  value: unknown,
  file: string,
): { observedResetAt?: Date } {
  if (value === undefined) {
    return {};
  }
  const message = `${file}: "observedResetAt" must be an ISO 8601 instant with a zone, such as "2026-09-12T08:00:00Z"`;
  if (typeof value !== "string" || !HAS_ZONE.test(value)) {
    throw new Error(message);
  }
  const observedResetAt = new Date(value);
  if (Number.isNaN(observedResetAt.getTime())) {
    throw new Error(message);
  }
  return { observedResetAt };
}

/**
 * A trailing `Z` or a `+hh:mm` / `-hh:mm` offset. Lower-case `z` counts:
 * RFC 3339 allows it and `Date` parses it, and a developer who wrote a zone
 * should not be told they wrote none.
 */
const HAS_ZONE = /(?:[Zz]|[+-]\d{2}:?\d{2})$/;

/**
 * A window's declared size. A token count, and never 0: an allowance of
 * nothing leaves nothing spendable, and the gate lets a window through while
 * it has consumed no more than it may, so 0 would authorise a run every
 * morning rather than stopping them. A developer who wants the mornings to
 * stop pauses the projects or raises the reserve.
 */
function isAllowance(value: number): value is TokenCount {
  return isTokenCount(value) && value > 0;
}

const BUDGET_FIELDS = [
  "fiveHourAllowance",
  "weeklyAllowance",
  "reserveFraction",
  "fiveHourReserveFraction",
  "spendCeiling",
  "maxConcurrentIterations",
  "sizes",
  "kinds",
  "unsizedCountsAs",
  "observedResetAt",
] as const;

/**
 * Complains about anything in `document` that is not one of `known`, calling
 * each key a `noun` — what the document's keys are to the developer who wrote
 * them.
 *
 * For a document whose every key is optional, an unrecognised key is
 * indistinguishable from a misspelled one, and a misspelling reads as a
 * setting the developer never made. Refusing the document is the only way that
 * mistake surfaces before a morning has run on it.
 */
function rejectUnknownFields(
  document: unknown,
  known: readonly string[],
  noun: string,
  file: string,
): void {
  if (!isRecord(document)) {
    throw new Error(`${file}: expected an object.`);
  }
  const unknown = Object.keys(document).filter(
    (field) => !known.includes(field),
  );
  if (unknown.length > 0) {
    throw new Error(
      `${file}: no such ${noun}: ${unknown.join(", ")}. Expected any of: ${known.join(", ")}.`,
    );
  }
}

/** `value` narrowed by `is`, `fallback` when absent, an error when neither. */
function numberField<T extends number>(
  value: unknown,
  is: (candidate: number) => candidate is T,
  message: string,
  fallback: T,
): T {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !is(value)) {
    throw new Error(`${message}: ${JSON.stringify(value)}`);
  }
  return value;
}

/** `value` narrowed by `is`, `fallback` when absent, an error when neither. */
function stringField<T extends string>(
  value: unknown,
  is: (candidate: string) => candidate is T,
  message: string,
  fallback: T,
): T {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || !is(value)) {
    throw new Error(`${message}: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * `{ "implementation": "sonnet", "review": "opus" }`
 *
 * Every kind is optional, and a kind left out has no default. A name is taken
 * as written, never checked against a list of models. What is refused is a
 * key that is not a kind, for the budget's reason: a misspelt kind reads
 * exactly like one left out, and would silently run on the image's model.
 */
function parseModelDefaults(document: unknown, file: string): ModelDefaults {
  if (document === undefined) {
    return {};
  }
  rejectUnknownFields(document, TICKET_KINDS, "kind", file);

  const defaults: Partial<Record<TicketKind, ModelDefault>> = {};
  for (const kind of TICKET_KINDS) {
    const entry = fieldOf(document, kind, file);
    if (entry === undefined) {
      continue;
    }
    defaults[kind] = parseModelDefault(entry, kind, file);
  }
  return defaults;
}

/** A kind's entry: a bare model name, or `{ "model": …, "effort"?: … }`. */
function parseModelDefault(
  entry: unknown,
  kind: TicketKind,
  file: string,
): ModelDefault {
  const where = `${file}: "${kind}"`;
  const model = isRecord(entry) ? entry["model"] : entry;
  if (typeof model !== "string" || !isModelName(model)) {
    throw new Error(
      `${where} must be ${MODEL_NAME_SHAPE}, or an object with such a "model": ${JSON.stringify(model)}`,
    );
  }
  if (!isRecord(entry)) {
    return { model };
  }
  rejectUnknownFields(entry, ["model", "effort"], "field", where);
  const effort = entry["effort"];
  if (effort === undefined) {
    return { model };
  }
  if (typeof effort !== "string" || !isEffortLevel(effort)) {
    throw new Error(
      `${where} has an "effort" that must be one of ${EFFORT_LEVELS.join(", ")}: ${JSON.stringify(effort)}`,
    );
  }
  return { model, effort };
}

/**
 * `{ "projects": { "owner/repo": { "lastWorkedAt": "…", "runs": [ … ] } } }`
 *
 * Keyed by repo slug, so a project renamed in the registry loses its history
 * rather than inheriting another project's.
 */
function parseState(document: unknown, file: string): State {
  if (document === undefined) {
    return { projects: new Map() };
  }
  const workedToday = fieldOf(document, "workedToday", file);
  const announcedOn = fieldOf(document, "announcedOn", file);
  const salvages = fieldOf(document, "salvages", file);
  const runSpans = fieldOf(document, "runSpans", file);
  const grants = fieldOf(document, "grants", file);
  const pendingMerges = fieldOf(document, "pendingMerges", file);
  const pendingReadies = fieldOf(document, "pendingReadies", file);
  return {
    projects: parseProjectStates(fieldOf(document, "projects", file), file),
    ...(workedToday !== undefined && {
      workedToday: parseWorkedToday(workedToday, `${file}: "workedToday"`),
    }),
    ...(announcedOn !== undefined && {
      announcedOn: parseDayField(announcedOn, `${file}: "announcedOn"`),
    }),
    ...(salvages !== undefined && {
      salvages: parseSalvages(salvages, `${file}: "salvages"`),
    }),
    ...(runSpans !== undefined && {
      runSpans: parseRunSpans(runSpans, `${file}: "runSpans"`),
    }),
    ...(grants !== undefined && {
      grants: parseGrants(grants, `${file}: "grants"`),
    }),
    ...(pendingMerges !== undefined && {
      pendingMerges: parsePendingMerges(pendingMerges, `${file}: "pendingMerges"`),
    }),
    ...(pendingReadies !== undefined && {
      pendingReadies: parsePendingReadies(pendingReadies, `${file}: "pendingReadies"`),
    }),
  };
}

/** `[{ "pullRequest": "https://github.com/owner/repo/pull/9", "deferredAt": "…" }]` */
function parsePendingReadies(value: unknown, where: string): PendingReady[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be a list of pending readies.`);
  }
  return value.map((pending, index) => {
    const at = `${where}: pending ready ${index + 1}`;
    const pullRequest = fieldOf(pending, "pullRequest", at);
    if (typeof pullRequest !== "string" || !isPullRequestUrl(pullRequest)) {
      throw new Error(`${at}: "pullRequest" must be a pull request URL: ${JSON.stringify(pullRequest)}`);
    }
    return { pullRequest, deferredAt: parseInstant(fieldOf(pending, "deferredAt", at), `${at}: "deferredAt"`) };
  });
}

/** `[{ "repo": "owner/repo", "number": 7, "pullRequest": "https://github.com/owner/repo/pull/9", "deferredAt": "…" }]` */
function parsePendingMerges(value: unknown, where: string): PendingMerge[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be a list of pending merges.`);
  }
  return value.map((pending, index) => {
    const at = `${where}: pending merge ${index + 1}`;
    const { repo, number } = parseWorkedTicket(pending, at);
    const pullRequest = fieldOf(pending, "pullRequest", at);
    if (typeof pullRequest !== "string" || !isPullRequestUrl(pullRequest)) {
      throw new Error(`${at}: "pullRequest" must be a pull request URL: ${JSON.stringify(pullRequest)}`);
    }
    const deferredAt = parseInstant(fieldOf(pending, "deferredAt", at), `${at}: "deferredAt"`);
    const grantVouched = fieldOf(pending, "grantVouched", at);
    if (grantVouched !== undefined && grantVouched !== true) {
      throw new Error(`${at}: "grantVouched" must be true when present: ${JSON.stringify(grantVouched)}`);
    }
    return { repo, number, pullRequest, deferredAt, ...(grantVouched === true && { grantVouched }) };
  });
}

/** `[{ "repo": "owner/repo", "number": 7, "grantedAt": "…", "label": "live-write" }]`, `label` absent for `turboable`. */
function parseGrants(value: unknown, where: string): GrantRecord[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be a list of grant records.`);
  }
  return value.map((grant, index) => {
    const at = `${where}: grant ${index + 1}`;
    const { repo, number } = parseWorkedTicket(grant, at);
    const label = fieldOf(grant, "label", at);
    if (label !== undefined && !isGrantLabel(label)) {
      throw new Error(`${at}: "label" must be one of ${GRANT_LABELS.join(", ")}: ${JSON.stringify(label)}`);
    }
    return {
      repo,
      number,
      grantedAt: parseInstant(fieldOf(grant, "grantedAt", at), `${at}: "grantedAt"`),
      ...(label !== undefined && { label }),
    };
  });
}

/**
 * `[{ "repo": "owner/repo", "number": 7, "branch": "issue-7-salvage",
 *    "stopShorts": 1 }]`
 */
function parseSalvages(value: unknown, where: string): Salvage[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be a list of salvages.`);
  }
  return value.map((salvage, index) =>
    parseSalvage(salvage, `${where}: salvage ${index + 1}`),
  );
}

function parseSalvage(salvage: unknown, where: string): Salvage {
  const { repo, number } = parseWorkedTicket(salvage, where);
  const branch = fieldOf(salvage, "branch", where);
  if (typeof branch !== "string" || !isBranch(branch)) {
    throw new Error(`${where}: "branch" must be a git branch name: ${JSON.stringify(branch)}`);
  }
  const stopShorts = fieldOf(salvage, "stopShorts", where);
  if (
    typeof stopShorts !== "number" ||
    !Number.isInteger(stopShorts) ||
    stopShorts < 0
  ) {
    throw new Error(
      `${where}: "stopShorts" must be a whole number of 0 or more: ${JSON.stringify(stopShorts)}`,
    );
  }
  return { repo, number, branch, stopShorts };
}

/**
 * `[{ "repo": "owner/repo", "number": 7, "startedAt": "…", "endedAt": "…",
 *    "openedBy": { "openedAt": "…", "process": 123 } }]`
 *
 * `endedAt` is absent on a span still open. `openedBy` is absent on a span
 * recorded before it existed.
 */
function parseRunSpans(value: unknown, where: string): RunSpan[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be a list of run spans.`);
  }
  return value.map((span, index) =>
    parseRunSpan(span, `${where}: span ${index + 1}`),
  );
}

function parseRunSpan(span: unknown, where: string): RunSpan {
  const { repo, number } = parseWorkedTicket(span, where);
  const startedAt = parseInstant(
    fieldOf(span, "startedAt", where),
    `${where}: "startedAt"`,
  );
  const endedAt = fieldOf(span, "endedAt", where);
  const openedBy = fieldOf(span, "openedBy", where);
  return {
    repo,
    number,
    startedAt,
    ...(endedAt !== undefined && {
      endedAt: parseInstant(endedAt, `${where}: "endedAt"`),
    }),
    ...(openedBy !== undefined && {
      openedBy: parseOpenInvocation(openedBy, `${where}: "openedBy"`),
    }),
  };
}

function parseDayField(value: unknown, where: string): Day {
  if (typeof value !== "string" || !isDay(value)) {
    throw new Error(
      `${where} must be a calendar day, as YYYY-MM-DD: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * `{ "day": "2026-01-01", "tickets": [{ "repo": "owner/repo", "number": 7,
 *    "recordedBy": { "openedAt": "…", "process": 123 } }] }`
 *
 * Read as written, whatever day it names: whether that day is today is the
 * loop's to judge, since only the loop has a clock. `recordedBy` is absent on
 * an entry written before it existed, read the same as one naming an
 * invocation no longer in the journal.
 */
function parseWorkedToday(value: unknown, where: string): WorkedToday {
  const recorded = parseDayField(fieldOf(value, "day", where), `${where}: "day"`);
  const tickets = fieldOf(value, "tickets", where);
  if (!Array.isArray(tickets)) {
    throw new Error(`${where}: "tickets" must be a list of tickets.`);
  }
  return {
    day: recorded,
    tickets: tickets.map((ticket, index) =>
      parseWorkedTicket(ticket, `${where}: ticket ${index + 1}`),
    ),
  };
}

/** `{ "repo": "owner/repo", "number": 432 }` — the ticket a worked or freed entry names. */
function ticketReference(
  value: unknown,
  where: string,
): { repo: RepoSlug; number: IssueNumber } {
  const repo = repoSlugField(value, where);
  const number = fieldOf(value, "number", where);
  if (typeof number !== "number" || !isIssueNumber(number)) {
    throw new Error(
      `${where}: "number" must be a whole number of 1 or more: ${JSON.stringify(number)}`,
    );
  }
  return { repo, number };
}

function parseWorkedTicket(ticket: unknown, where: string): WorkedTicket {
  return {
    ...ticketReference(ticket, where),
    ...recordedByField(fieldOf(ticket, "recordedBy", where), where),
  };
}

function recordedByField(
  value: unknown,
  where: string,
): { recordedBy?: OpenInvocation } {
  if (value === undefined) {
    return {};
  }
  return { recordedBy: parseOpenInvocation(value, `${where}: "recordedBy"`) };
}

/** The `openedAt` + `process` pair identifying an invocation, read from `value`. */
function parseOpenInvocation(value: unknown, where: string): OpenInvocation {
  return {
    openedAt: parseInstant(fieldOf(value, "openedAt", where), `${where}: "openedAt"`),
    process: processField(fieldOf(value, "process", where), where),
  };
}

function parseProjectStates(
  projects: unknown,
  file: string,
): Map<RepoSlug, ProjectState> {
  const state = new Map<RepoSlug, ProjectState>();
  if (projects === undefined) {
    return state;
  }
  if (!isRecord(projects)) {
    throw new Error(`${file}: "projects" must map a repo slug to its state.`);
  }

  for (const [repo, entry] of Object.entries(projects)) {
    const where = `${file}: ${repo}`;
    if (!isRepoSlug(repo)) {
      throw new Error(`${where}: not a repo slug, expected owner/repo.`);
    }

    const lastWorkedAt = fieldOf(entry, "lastWorkedAt", where);
    const announcementWatermark = fieldOf(entry, "announcementWatermark", where);
    const triageJudged = fieldOf(entry, "triageJudged", where);
    const runs = fieldOf(entry, "runs", where) ?? [];
    if (!Array.isArray(runs)) {
      throw new Error(`${where}: "runs" must be a list of runs.`);
    }

    state.set(repo, {
      ...(lastWorkedAt !== undefined && {
        lastWorkedAt: parseInstant(lastWorkedAt, `${where}: "lastWorkedAt"`),
      }),
      ...(announcementWatermark !== undefined && {
        announcementWatermark: parseInstant(announcementWatermark, `${where}: "announcementWatermark"`),
      }),
      ...(triageJudged !== undefined && { triageJudged: parseTriageJudged(triageJudged, `${where}: "triageJudged"`) }),
      runs: runs.map((run, index) => parseRun(run, `${where}: run ${index + 1}`)),
    });
  }

  return state;
}

/** The judged forks as the document keeps them: ticket number to the instant it last changed. */
function parseTriageJudged(value: unknown, where: string): Map<IssueNumber, Date> {
  if (!isRecord(value)) {
    throw new Error(`${where}: must map a ticket number to an instant.`);
  }
  return new Map(
    Object.entries(value).map(([key, at]) => {
      const number = Number(key);
      if (!isIssueNumber(number)) {
        throw new Error(`${where}: ${JSON.stringify(key)} is not a ticket number.`);
      }
      return [number, parseInstant(at, `${where}: ${key}`)];
    }),
  );
}

function parseRun(run: unknown, where: string): RunCost {
  const tokensUsed = fieldOf(run, "tokensUsed", where);
  if (typeof tokensUsed !== "number" || !isTokenCount(tokensUsed)) {
    throw new Error(
      `${where}: "tokensUsed" must be a whole number of 0 or more: ${JSON.stringify(tokensUsed)}`,
    );
  }
  const optional = <T,>(
    name: string,
    isValid: (value: unknown) => value is T,
    expected: string,
  ): T | undefined => {
    const value = fieldOf(run, name, where);
    if (value !== undefined && !isValid(value)) {
      throw new Error(`${where}: "${name}" must be ${expected}: ${JSON.stringify(value)}`);
    }
    return value;
  };
  const kind = optional("kind", (v): v is TicketKind => typeof v === "string" && isTicketKind(v), "a ticket kind");
  const repo = optional("repo", (v): v is RepoSlug => typeof v === "string" && isRepoSlug(v), "a repo slug, as owner/repo");
  const number = optional("number", (v): v is IssueNumber => typeof v === "number" && isIssueNumber(v), "an issue number");
  const size = optional("size", (v): v is Size => typeof v === "string" && isSize(v), "a ticket size");
  const model = optional("model", (v): v is ModelName => typeof v === "string" && isModelName(v), "a model name");
  return {
    at: parseInstant(fieldOf(run, "at", where), `${where}: "at"`),
    tokensUsed,
    ...(kind !== undefined && { kind }),
    ...(repo !== undefined && { repo }),
    ...(number !== undefined && { number }),
    ...(size !== undefined && { size }),
    ...(model !== undefined && { model }),
  };
}

/** The `"repo"` field of `value`, which must be a repo slug. */
function repoSlugField(value: unknown, where: string): RepoSlug {
  const repo = fieldOf(value, "repo", where);
  if (typeof repo !== "string" || !isRepoSlug(repo)) {
    throw new Error(
      `${where}: "repo" must be a repo slug, as owner/repo: ${JSON.stringify(repo)}`,
    );
  }
  return repo;
}

function parseInstant(value: unknown, where: string): Date {
  const at = typeof value === "string" ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(at.getTime())) {
    throw new Error(
      `${where} must be an ISO 8601 timestamp: ${JSON.stringify(value)}`,
    );
  }
  return at;
}

function fieldOf(value: unknown, field: string, where: string): unknown {
  if (!isRecord(value)) {
    throw new Error(`${where}: expected an object.`);
  }
  return value[field];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The registry as the developer would have written it by hand: defaults left
 * out, so a project they never paused, never made turbo and never
 * prioritised stays the one field it started as.
 */
function formatRegistry(projects: RegisteredProject[]): string {
  const entries = projects.map((project) => ({
    repo: project.repo,
    ...(project.paused && { paused: true }),
    ...(project.turbo && { turbo: true }),
    ...(project.priority !== undefined && { priority: project.priority }),
    ...(project.manager === true && { manager: true }),
    ...(project.ui === true && { ui: true }),
    ...(project.apps !== undefined && { apps: project.apps }),
    ...(project.mounts !== undefined && { mounts: project.mounts }),
    ...(project.credential !== undefined && { credential: project.credential }),
  }));

  return `${JSON.stringify({ projects: entries }, undefined, 2)}\n`;
}

/** Indented and newline-terminated: the document is read in diffs. */
function formatState(state: State): string {
  const projects = Object.fromEntries(
    [...state.projects].map(([repo, project]) => [
      repo,
      {
        ...(project.lastWorkedAt !== undefined && {
          lastWorkedAt: project.lastWorkedAt.toISOString(),
        }),
        ...(project.announcementWatermark !== undefined && {
          announcementWatermark: project.announcementWatermark.toISOString(),
        }),
        ...(project.triageJudged !== undefined && {
          triageJudged: Object.fromEntries(
            [...project.triageJudged].map(([number, at]) => [number, at.toISOString()]),
          ),
        }),
        runs: project.runs.map((run) => ({
          at: run.at.toISOString(),
          tokensUsed: run.tokensUsed,
          ...(run.kind !== undefined && { kind: run.kind }),
          ...(run.repo !== undefined && { repo: run.repo }),
          ...(run.number !== undefined && { number: run.number }),
          ...(run.size !== undefined && { size: run.size }),
          ...(run.model !== undefined && { model: run.model }),
        })),
      },
    ]),
  );

  const workedToday = state.workedToday && {
    day: state.workedToday.day,
    tickets: state.workedToday.tickets.map((ticket) => ({
      repo: ticket.repo,
      number: ticket.number,
      ...(ticket.recordedBy !== undefined && {
        recordedBy: formatOpenInvocation(ticket.recordedBy),
      }),
    })),
  };

  const salvages = state.salvages?.map((salvage) => ({ ...salvage }));

  const runSpans = state.runSpans?.map((span) => ({
    repo: span.repo,
    number: span.number,
    startedAt: span.startedAt.toISOString(),
    ...(span.endedAt !== undefined && { endedAt: span.endedAt.toISOString() }),
    ...(span.openedBy !== undefined && { openedBy: formatOpenInvocation(span.openedBy) }),
  }));

  const grants = state.grants?.map((grant) => ({
    repo: grant.repo,
    number: grant.number,
    grantedAt: grant.grantedAt.toISOString(),
    ...(grant.label !== undefined && { label: grant.label }),
  }));

  const pendingMerges = state.pendingMerges?.map((pending) => ({
    repo: pending.repo,
    number: pending.number,
    pullRequest: pending.pullRequest,
    deferredAt: pending.deferredAt.toISOString(),
    ...(pending.grantVouched === true && { grantVouched: true }),
  }));

  const pendingReadies = state.pendingReadies?.map((pending) => ({
    pullRequest: pending.pullRequest,
    deferredAt: pending.deferredAt.toISOString(),
  }));

  return `${JSON.stringify(
    { projects, workedToday, announcedOn: state.announcedOn, salvages, runSpans, grants, pendingMerges, pendingReadies },
    undefined,
    2,
  )}\n`;
}

const RECORD_FIELDS = [
  "openedAt",
  "process",
  "runs",
  "closedAt",
  "outcome",
  "projects",
  "freed",
  "standDownReason",
  "summaryLocation",
  "summaryFailure",
  "exitCode",
] as const;

/**
 * `{ "records": [{ "openedAt": "…", "process": 123, "closedAt": "…",
 *    "outcome": "work-selected", "projects": [{ "repo": "owner/repo",
 *    "tokensUsed": 12000 }], "freed": [{ "repo": "owner/repo", "number": 432 }],
 *    "standDownReason": "…",
 *    "summaryLocation": "https://github.com/owner/repo/issues/1",
 *    "summaryFailure": { "reason": "…", "keptAt": "…" } }] }`
 *
 * A record with no `closedAt` is in flight, and carries only `runs` and
 * `freed` besides — the other fields closing adds are read only once
 * `closedAt` says they were written.
 */
function parseJournal(document: unknown, file: string): Journal {
  if (document === undefined) {
    return { records: [] };
  }
  const records = fieldOf(document, "records", file);
  if (records === undefined) {
    return { records: [] };
  }
  if (!Array.isArray(records)) {
    throw new Error(`${file}: "records" must be a list of invocation records.`);
  }
  return {
    records: records.map((record, index) =>
      parseInvocationRecord(record, `${file}: record ${index + 1}`),
    ),
  };
}

function parseInvocationRecord(
  record: unknown,
  where: string,
): InvocationRecord {
  rejectUnknownFields(record, RECORD_FIELDS, "field", where);

  const { openedAt, process } = parseOpenInvocation(record, where);
  const runs = runsField(fieldOf(record, "runs", where), where);
  const freed = freedField(fieldOf(record, "freed", where), where);

  const closedAt = fieldOf(record, "closedAt", where);
  if (closedAt === undefined) {
    return { openedAt, process, ...runs, ...freed };
  }

  return {
    openedAt,
    process,
    ...runs,
    ...freed,
    closedAt: parseInstant(closedAt, `${where}: "closedAt"`),
    outcome: outcomeField(fieldOf(record, "outcome", where), where),
    projects: journaledProjectsField(fieldOf(record, "projects", where), where),
    ...standDownReasonField(fieldOf(record, "standDownReason", where), where),
    ...summaryLocationField(fieldOf(record, "summaryLocation", where), where),
    ...summaryFailureField(fieldOf(record, "summaryFailure", where), where),
    ...exitCodeField(fieldOf(record, "exitCode", where), where),
  };
}

/**
 * `[{ "kind": "review", "repo": "owner/repo", "number": 7,
 *    "startedAt": "…", "transcriptDirectory": "/…/transcripts/review-abc123",
 *    "pullRequest": "https://github.com/owner/repo/pull/12" }]`
 */
function runsField(value: unknown, where: string): { runs?: RunInProgress[] } {
  if (value === undefined) {
    return {};
  }
  if (!Array.isArray(value)) {
    throw new Error(`${where}: "runs" must be a list of runs in progress.`);
  }
  return {
    runs: value.map((run, index) =>
      parseRunInProgress(run, `${where}: run ${index + 1}`),
    ),
  };
}

function parseRunInProgress(run: unknown, where: string): RunInProgress {
  const repo = repoSlugField(run, where);
  const number = fieldOf(run, "number", where);
  if (typeof number !== "number" || !isIssueNumber(number)) {
    throw new Error(
      `${where}: "number" must be a whole number of 1 or more: ${JSON.stringify(number)}`,
    );
  }
  const kind = fieldOf(run, "kind", where);
  if (typeof kind !== "string" || !isTicketKind(kind)) {
    throw new Error(
      `${where}: "kind" must be one of ${TICKET_KINDS.join(", ")}: ${JSON.stringify(kind)}`,
    );
  }
  const transcriptDirectory = fieldOf(run, "transcriptDirectory", where);
  if (
    typeof transcriptDirectory !== "string" ||
    !isTranscriptDirectory(transcriptDirectory)
  ) {
    throw new Error(
      `${where}: "transcriptDirectory" must be an absolute path: ${JSON.stringify(transcriptDirectory)}`,
    );
  }
  return {
    kind,
    repo,
    number,
    startedAt: parseInstant(fieldOf(run, "startedAt", where), `${where}: "startedAt"`),
    transcriptDirectory,
    ...pullRequestField(fieldOf(run, "pullRequest", where), where),
    ...progressField(fieldOf(run, "progress", where), where),
  };
}

/**
 * `{ "toolCalls": 12, "lastTool": { "name": "Bash", "at": "…" }, "lastEventAt": "…" }`
 * — absent on a run recorded before progress was kept.
 */
function progressField(value: unknown, where: string): { progress?: RunProgress } {
  if (value === undefined) {
    return {};
  }
  const at = `${where}: "progress"`;
  const toolCalls = expectField(fieldOf(value, "toolCalls", at), "number", "toolCalls", at);
  const lastTool = fieldOf(value, "lastTool", at);
  return {
    progress: {
      toolCalls,
      ...(lastTool !== undefined && {
        lastTool: {
          name: expectField(fieldOf(lastTool, "name", at), "string", "name", at),
          at: parseInstant(fieldOf(lastTool, "at", at), `${at} "lastTool" "at"`),
        },
      }),
      lastEventAt: parseInstant(fieldOf(value, "lastEventAt", at), `${at} "lastEventAt"`),
    },
  };
}

function pullRequestField(
  value: unknown,
  where: string,
): { pullRequest?: PullRequestUrl } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || !isPullRequestUrl(value)) {
    throw new Error(
      `${where}: "pullRequest" must be a pull request URL: ${JSON.stringify(value)}`,
    );
  }
  return { pullRequest: value };
}

function processField(value: unknown, where: string): ProcessId {
  if (typeof value !== "number" || !isProcessId(value)) {
    throw new Error(
      `${where}: "process" must be a whole number above 0: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function outcomeField(value: unknown, where: string): InvocationOutcome {
  if (typeof value !== "string" || !isInvocationOutcome(value)) {
    throw new Error(
      `${where}: "outcome" must be one of ${INVOCATION_OUTCOMES.join(", ")}: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function journaledProjectsField(
  value: unknown,
  where: string,
): JournaledProject[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where}: "projects" must be a list of projects.`);
  }
  return value.map((project, index) => {
    const projectWhere = `${where}: project ${index + 1}`;
    const repo = repoSlugField(project, projectWhere);
    const tokensUsed = fieldOf(project, "tokensUsed", projectWhere);
    if (typeof tokensUsed !== "number" || !isTokenCount(tokensUsed)) {
      throw new Error(
        `${projectWhere}: "tokensUsed" must be a whole number of tokens, 0 or more: ${JSON.stringify(tokensUsed)}`,
      );
    }
    return { repo, tokensUsed };
  });
}

/** `[{ "repo": "owner/repo", "number": 432 }]` — absent on a record written before it was kept. */
function freedField(
  value: unknown,
  where: string,
): { freed?: JournaledFreedEntry[] } {
  if (value === undefined) {
    return {};
  }
  if (!Array.isArray(value)) {
    throw new Error(`${where}: "freed" must be a list of tickets.`);
  }
  return {
    freed: value.map((entry, index) =>
      ticketReference(entry, `${where}: freed ${index + 1}`),
    ),
  };
}

function standDownReasonField(
  value: unknown,
  where: string,
): { standDownReason?: string } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string") {
    throw new Error(`${where}: "standDownReason" must be a string: ${JSON.stringify(value)}`);
  }
  return { standDownReason: value };
}

function summaryLocationField(
  value: unknown,
  where: string,
): { summaryLocation?: IssueUrl } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || !isIssueUrl(value)) {
    throw new Error(
      `${where}: "summaryLocation" must be an issue URL: ${JSON.stringify(value)}`,
    );
  }
  return { summaryLocation: value };
}

function summaryFailureField(
  value: unknown,
  where: string,
): { summaryFailure?: JournaledSummaryFailure } {
  if (value === undefined) {
    return {};
  }
  const failureWhere = `${where}: "summaryFailure"`;
  const reason = fieldOf(value, "reason", failureWhere);
  if (typeof reason !== "string") {
    throw new Error(
      `${failureWhere}: "reason" must be a string: ${JSON.stringify(reason)}`,
    );
  }
  const keptAt = fieldOf(value, "keptAt", failureWhere);
  if (
    keptAt !== undefined &&
    (typeof keptAt !== "string" || !isKeptSummaryPath(keptAt))
  ) {
    throw new Error(
      `${failureWhere}: "keptAt" must be an absolute path: ${JSON.stringify(keptAt)}`,
    );
  }
  return {
    summaryFailure: { reason, ...(keptAt !== undefined && { keptAt }) },
  };
}

function exitCodeField(value: unknown, where: string): { exitCode?: ExitCode } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "number" || !isExitCode(value)) {
    throw new Error(
      `${where}: "exitCode" must be a whole number from 0 to 255: ${JSON.stringify(value)}`,
    );
  }
  return { exitCode: exitCode(value) };
}

/** Indented and newline-terminated: the document is read in diffs. */
/** The `openedAt` + `process` pair identifying an invocation, as the document names them. */
function formatOpenInvocation(open: OpenInvocation): { openedAt: string; process: ProcessId } {
  return { openedAt: open.openedAt.toISOString(), process: open.process };
}

/** `RunProgress` as the document stores it: every instant an ISO string. */
interface StoredRunProgress {
  toolCalls: number;
  lastTool?: { name: string; at: string };
  lastEventAt: string;
}

/** `RunInProgress` as the document stores it: every instant an ISO string, `progress` included. */
type StoredRunInProgress = Omit<RunInProgress, "startedAt" | "progress"> & {
  startedAt: string;
  progress?: StoredRunProgress;
};

/** The inverse of `progressField`: keep the two together. */
function formatRunProgress(progress: RunProgress): StoredRunProgress {
  return {
    toolCalls: progress.toolCalls,
    ...(progress.lastTool !== undefined && {
      lastTool: { name: progress.lastTool.name, at: progress.lastTool.at.toISOString() },
    }),
    lastEventAt: progress.lastEventAt.toISOString(),
  };
}

function formatRunInProgress(run: RunInProgress): StoredRunInProgress {
  return {
    kind: run.kind,
    repo: run.repo,
    number: run.number,
    startedAt: run.startedAt.toISOString(),
    transcriptDirectory: run.transcriptDirectory,
    ...(run.pullRequest !== undefined && { pullRequest: run.pullRequest }),
    ...(run.progress !== undefined && { progress: formatRunProgress(run.progress) }),
  };
}

/** The entries `record` freed, as the document writes them — nothing when it names none. */
function formatFreed(record: InvocationRecord): { freed?: JournaledFreedEntry[] } {
  return record.freed === undefined
    ? {}
    : { freed: record.freed.map(({ repo, number }) => ({ repo, number })) };
}

function formatJournal(journal: Journal): string {
  const records = journal.records.map((record) => ({
    ...formatOpenInvocation(record),
    ...(record.runs !== undefined &&
      record.runs.length > 0 && { runs: record.runs.map(formatRunInProgress) }),
    ...(record.closedAt === undefined && formatFreed(record)),
    ...(record.closedAt !== undefined && {
      closedAt: record.closedAt.toISOString(),
      outcome: record.outcome,
      projects: (record.projects ?? []).map(({ repo, tokensUsed }) => ({
        repo,
        tokensUsed,
      })),
      ...formatFreed(record),
      ...(record.standDownReason !== undefined && {
        standDownReason: record.standDownReason,
      }),
      ...(record.summaryLocation !== undefined && {
        summaryLocation: record.summaryLocation,
      }),
      ...(record.summaryFailure !== undefined && {
        summaryFailure: {
          reason: record.summaryFailure.reason,
          ...(record.summaryFailure.keptAt !== undefined && {
            keptAt: record.summaryFailure.keptAt,
          }),
        },
      }),
      ...(record.exitCode !== undefined && { exitCode: record.exitCode }),
    }),
  }));

  return `${JSON.stringify({ records }, undefined, 2)}\n`;
}

/** `{ "discoveries": [{ "repo": "owner/repo", "number": 7, "kind": "correction", "title": "…", "filedAt": "…" }] }` */
function parseRecordedDiscoveries(document: unknown, file: string): RecordedDiscovery[] {
  if (document === undefined) {
    return [];
  }
  const discoveries = fieldOf(document, "discoveries", file);
  if (!Array.isArray(discoveries)) {
    throw new Error(`${file}: "discoveries" must be a list.`);
  }
  return discoveries.map((discovery, index) => {
    const at = `${file}: discovery ${index + 1}`;
    const kind = fieldOf(discovery, "kind", at);
    if (!isDiscoveryKind(kind)) {
      throw new Error(`${at}: "kind" must be one of ${DISCOVERY_KINDS.join(", ")}: ${JSON.stringify(kind)}`);
    }
    const title = fieldOf(discovery, "title", at);
    if (typeof title !== "string") {
      throw new Error(`${at}: "title" must be a string: ${JSON.stringify(title)}`);
    }
    return {
      ...ticketReference(discovery, at),
      kind,
      title,
      filedAt: parseInstant(fieldOf(discovery, "filedAt", at), `${at}: "filedAt"`),
    };
  });
}

function formatRecordedDiscoveries(discoveries: readonly RecordedDiscovery[]): string {
  const formatted = discoveries.map(({ repo, number, kind, title, filedAt }) => ({
    repo,
    number,
    kind,
    title,
    filedAt: filedAt.toISOString(),
  }));
  return `${JSON.stringify({ discoveries: formatted }, undefined, 2)}\n`;
}
