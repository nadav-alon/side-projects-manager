/**
 * What the summary says in public. The summary issue is readable by anyone the
 * manager repo is, so what it carries about a private project is held to what
 * is already public — ticket and pull request numbers and outcomes — and what
 * it carries about any project never includes a path on this host or a raw
 * error: both point at the local journal instead. See CONTEXT.md's "Summary".
 */

import { isRepoSlug, type RepoSlug } from "./ports/repo-slug.ts";

/** What stands where something withheld from a published summary was. */
export const JOURNAL_POINTER = "(see the local journal)";

/**
 * The fields of a private project's facts that may survive publication, when
 * their value also reads as a word or a slug: what kind of thing happened,
 * where, and what it came to. Every other string under a private project — a
 * title, a branch, a reason, an error — is withheld, and so is free text under
 * one of these keys. A list of what may be said rather than of what may not,
 * so a field added later is withheld until someone decides it is public.
 */
const PUBLIC_KEYS: ReadonlySet<string> = new Set(["kind", "repo", "publisher", "action", "outcome", "verdict"]);

/** A word, or a slug: no spaces, so no sentence of error text. */
const ENUM_LIKE = /^[\w.-]+(?:\/[\w.-]+)?$/;

/** A pull request or issue address: nothing in it but the project and a number. */
const NUMBERED_ADDRESS = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/\d+$/;

const PATH_CHAR = "[\\p{L}\\p{N}_.@+-]";

/** A `file:` URL, to the end of its word. */
const FILE_URL = /file:\/\/[^\s"'`)]*/giu;

/** A quoted path, spaces and all. */
const QUOTED_PATH = /(["'`])(?:~\/|\/|[A-Za-z]:[\\/]|\\\\)[^"'`\n]*\1/g;

/** A Windows drive path or a UNC path, to the end of its word. */
const WINDOWS_PATH = /(?<![\p{L}\p{N}_])(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`)]*/gu;

/** An absolute or home-relative path on this host, of any depth, not part of a longer word or URL. */
const UNIX_PATH = new RegExp(
  `(?<![\\p{L}\\p{N}_/.@#-])(?:~\\/(?:${PATH_CHAR}+\\/?)*|(?:\\/${PATH_CHAR}+)+\\/?)`,
  "gu",
);

/** `text` with every host path replaced by {@link JOURNAL_POINTER}. */
export function withoutHostPaths(text: string): string {
  return text
    .replace(FILE_URL, JOURNAL_POINTER)
    .replace(QUOTED_PATH, JOURNAL_POINTER)
    .replace(WINDOWS_PATH, JOURNAL_POINTER)
    .replace(UNIX_PATH, JOURNAL_POINTER);
}

/** Every project `node`'s own fields name: by `repo`, `publisher`, `project`, its ticket, or a pull request or issue address. */
function reposOfNode(node: object): RepoSlug[] {
  const fields = node as Record<string, unknown> & { ticket?: { repo?: unknown } | null };
  const candidates: unknown[] = [fields.repo, fields.publisher, fields.project, fields.ticket?.repo];
  for (const field of Object.values(fields)) {
    if (typeof field === "string") {
      candidates.push(NUMBERED_ADDRESS.exec(field)?.[1]);
    }
  }
  return candidates.filter((candidate): candidate is RepoSlug => typeof candidate === "string" && isRepoSlug(candidate));
}

/**
 * `value` as a public reader may have it: everything under an object that names
 * a private project (see {@link reposOfNode}) keeps its numbers, dates,
 * booleans, pull request and issue addresses and the {@link PUBLIC_KEYS}
 * strings that read as words, and has every other string replaced by
 * {@link JOURNAL_POINTER}. The input is not changed.
 */
export function redactedForPublication<T>(value: T, isPrivate: (repo: RepoSlug) => boolean): T {
  return walk(value, isPrivate, false, undefined) as T;
}

function walk(
  value: unknown,
  isPrivate: (repo: RepoSlug) => boolean,
  inPrivate: boolean,
  key: string | undefined,
): unknown {
  if (typeof value === "string") {
    const public_ = (key !== undefined && PUBLIC_KEYS.has(key) && ENUM_LIKE.test(value)) || NUMBERED_ADDRESS.test(value);
    return inPrivate && !public_ ? JOURNAL_POINTER : value;
  }
  if (typeof value !== "object" || value === null || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => walk(item, isPrivate, inPrivate, key));
  }
  if (value instanceof Map) {
    return new Map(
      [...value].map(([k, v]) => [k, walk(v, isPrivate, inPrivate, key)] as const),
    );
  }
  if (value instanceof Set) {
    return new Set([...value].map((item) => walk(item, isPrivate, inPrivate, key)));
  }
  const within = inPrivate || reposOfNode(value).some(isPrivate);
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, walk(v, isPrivate, within, k)]),
  );
}

/** Every project `value` names at any depth, as {@link reposOfNode} reads them. */
export function reposNamed(value: unknown): Set<RepoSlug> {
  const named = new Set<RepoSlug>();
  collect(value, named);
  return named;
}

function collect(value: unknown, into: Set<RepoSlug>): void {
  if (typeof value !== "object" || value === null || value instanceof Date) {
    return;
  }
  const children = value instanceof Map || value instanceof Set ? [...value.values()] : Object.values(value);
  if (!Array.isArray(value) && !(value instanceof Map) && !(value instanceof Set)) {
    for (const repo of reposOfNode(value)) {
      into.add(repo);
    }
  }
  for (const child of children) {
    collect(child, into);
  }
}
