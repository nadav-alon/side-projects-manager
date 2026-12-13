/**
 * What the summary says in public. The summary issue is readable by anyone the
 * manager repo is, so what it carries about a private project is held to what
 * is already public — ticket and pull request numbers and outcomes — and what
 * it carries about any project never includes a path on this host or a raw
 * error: both point at the local journal instead. See CONTEXT.md's "Summary".
 */

/** What stands where something withheld from a published summary was. */
export const JOURNAL_POINTER = "(see the local journal)";

/**
 * The fields of a private project's facts that survive publication: what
 * kind of thing happened, where, and its address. Every other string under a
 * private project — a title, a branch, a reason, an error — is withheld.
 * A list of what may be said rather than of what may not, so a field added
 * later is withheld until someone decides it is public.
 */
const PUBLIC_KEYS: ReadonlySet<string> = new Set(["kind", "repo", "publisher", "url", "action", "outcome", "verdict"]);

/** A pull request or issue address: nothing in it but the project and a number. */
const NUMBERED_ADDRESS = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+$/;

/** An absolute or home-relative path on this host: at least two segments, not part of a longer word or URL. */
const HOST_PATH = /(?<![\w:/.@#-])(?:~|\/)(?:[\w.@+-]+\/)+[\w.@+-]*/g;

/** `text` with every host path replaced by {@link JOURNAL_POINTER}. */
export function withoutHostPaths(text: string): string {
  return text.replace(HOST_PATH, JOURNAL_POINTER);
}

function isSlug(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]+\/[\w.-]+$/.test(value);
}

/** Whether `node` names a private project, itself or by its ticket. */
function namesPrivate(node: object, isPrivate: (repo: string) => boolean): boolean {
  const named = node as { repo?: unknown; publisher?: unknown; ticket?: { repo?: unknown } | null };
  return [named.repo, named.publisher, named.ticket?.repo].some(
    (candidate) => isSlug(candidate) && isPrivate(candidate),
  );
}

/**
 * `value` as a public reader may have it: everything under an object that names
 * a private project (by `repo`, `publisher`, or its `ticket`'s repo) keeps its
 * numbers, dates, booleans and the {@link PUBLIC_KEYS} strings, and has every
 * other string replaced by {@link JOURNAL_POINTER}. The input is not changed.
 */
export function redactedForPublication<T>(value: T, isPrivate: (repo: string) => boolean): T {
  return walk(value, isPrivate, false, undefined) as T;
}

function walk(
  value: unknown,
  isPrivate: (repo: string) => boolean,
  inPrivate: boolean,
  key: string | undefined,
): unknown {
  if (typeof value === "string") {
    const public_ = (key !== undefined && PUBLIC_KEYS.has(key)) || NUMBERED_ADDRESS.test(value);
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
  const within = inPrivate || namesPrivate(value, isPrivate);
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, walk(v, isPrivate, within, k)]),
  );
}

/** Every project `value` names, by `repo`, `publisher` or a ticket's repo, at any depth. */
export function reposNamed(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value !== "object" || value === null || value instanceof Date) {
    return into;
  }
  const children = value instanceof Map || value instanceof Set ? [...value.values()] : Object.values(value);
  if (!Array.isArray(value) && !(value instanceof Map) && !(value instanceof Set)) {
    const named = value as { repo?: unknown; publisher?: unknown; ticket?: { repo?: unknown } | null };
    for (const candidate of [named.repo, named.publisher, named.ticket?.repo]) {
      if (isSlug(candidate)) {
        into.add(candidate);
      }
    }
  }
  for (const child of children) {
    reposNamed(child, into);
  }
  return into;
}
