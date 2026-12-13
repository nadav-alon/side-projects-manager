import type { PromptOrigin, Register } from 'claude-code'

import {
  describeTicket,
  isGithubLogin,
  ISSUE_FIELDS,
  issueRef,
  parseBlockers,
  parseIssue,
  referencesIn,
  repoSlug,
  type GithubLogin,
  type IssueNumber,
  type IssueRef,
  type RepoSlug,
  type Ticket,
} from './ticket'

type Run = (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

/** A ticket whose repo is known: a bare `#n` once the session repo is looked up. */
type Resolved = { repo: RepoSlug; number: IssueNumber }

/** `gh`, run on the host from the session's working directory; throws with its own words on failure. */
async function gh(run: Run, ...argv: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await run(['gh', ...argv])
  if (exitCode !== 0) throw new Error(stderr.trim() || `gh ${argv[0]} exited ${exitCode}`)
  return stdout
}

/** The repo the session's working directory is a clone of. */
async function currentRepo(run: Run): Promise<RepoSlug> {
  return repoSlug((await gh(run, 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner')).trim())
}

/** The login `gh` is authenticated as, the developer's own; null when it cannot be told. */
async function viewerLogin(run: Run): Promise<GithubLogin | null> {
  try {
    const login = (await gh(run, 'api', 'user', '--jq', '.login')).trim()
    return isGithubLogin(login) ? login : null
  } catch {
    return null
  }
}

/** The ticket and, when it is open, its open blockers; the blockers failing alone leaves them unknown rather than losing the ticket. */
async function fetchTicket(run: Run, { repo, number }: Resolved): Promise<Ticket> {
  const issue = parseIssue(await gh(run, 'issue', 'view', String(number), '--repo', repo, '--json', ISSUE_FIELDS))
  // A closed ticket is not appended, so its blockers are not asked for.
  if (!issue.open) return { ...issue, blockers: null }
  try {
    const out = await gh(
      run,
      'api',
      '--paginate',
      `repos/${repo}/issues/${number}/dependencies/blocked_by`,
      '--jq',
      '.[] | select(.state == "open") | (.repository_url | sub(".*/repos/"; "")) + "#" + (.number | tostring)',
    )
    return { ...issue, blockers: parseBlockers(out) }
  } catch {
    return { ...issue, blockers: null }
  }
}

/** The first line of an error's message: a note is one line. */
function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]
}

/** How many named tickets one prompt may pull in; the rest are left as typed. */
const MAX_REFERENCES = 5

/** Whether the prompt is the developer's own: their Enter in the composer, a prompt that arrives unclassified (typed, queued, accepted as a suggestion or spoken), a message from their chat app, their phone or an SDK host, or a plugin sending their words. An unstamped one counts too. Any other, a background task's notification for one, names tickets that are not theirs to read; a kind not listed here is skipped, so a new one fails closed. */
function isDevelopersOwn({ origin }: { origin?: PromptOrigin }): boolean {
  if (origin === undefined) return true
  switch (origin.kind) {
    case 'composer':
    case 'unclassified':
    case 'channel':
    case 'bridge':
    case 'sdk':
      return true
    case 'plugin':
      return origin.asUser === true
    default:
      return false
  }
}

export const register: Register = on => {
  on('prompt.submit', async ($, e, next) => {
    if (!isDevelopersOwn(e)) return next(e)
    const named = referencesIn(e.text)
    if (named.length === 0) return next(e)

    const cwd = await $.session.cwd()
    const run: Run = argv => $.process.run(argv, { cwd })
    const blocks: string[] = []
    const notes: string[] = []

    // The session repo is looked up once, and only when a bare #n needs it; its failing is one note, not one per #n.
    const bare = named.filter(reference => reference.repo === null)
    let sessionRepo: RepoSlug | null = null
    if (bare.length > 0) {
      try {
        sessionRepo = await currentRepo(run)
      } catch (error) {
        const names = bare.map(reference => `#${reference.number}`).join(', ')
        notes.push(`${$.plugin.name}: could not fetch ${names}: the session repo is unknown (${firstLine(error)})`)
      }
    }

    // Deduped once resolved, so a bare #42 and acme/pilot#42 typed in acme/pilot are one ticket.
    const resolved = new Map<IssueRef, Resolved>()
    for (const { repo: typedRepo, number } of named) {
      const repo = typedRepo ?? sessionRepo
      if (repo === null) continue
      const ref = issueRef(repo, number)
      if (!resolved.has(ref)) resolved.set(ref, { repo, number })
    }
    // A closed ticket takes no slot: the cap counts the tickets appended.
    // The developer's login is looked up at most once, on the first open ticket, whether or not it succeeds.
    let viewer: Promise<GithubLogin | null> | undefined
    let looked = 0
    for (const [ref, target] of resolved) {
      if (blocks.length === MAX_REFERENCES) break
      looked++
      try {
        const ticket = await fetchTicket(run, target)
        if (ticket.open) {
          viewer ??= viewerLogin(run)
          blocks.push(describeTicket(ref, ticket, await viewer))
        }
        else notes.push(`${$.plugin.name}: ${ref} is closed, not appended`)
      } catch (error) {
        notes.push(`${$.plugin.name}: could not fetch ${ref}: ${firstLine(error)}`)
      }
    }
    if (resolved.size > looked) {
      notes.push(`${$.plugin.name}: ${resolved.size} tickets named, the first ${looked} fetched.`)
    }
    for (const note of notes) $.ui.toast(note)
    return next({ ...e, context: [...(e.context ?? []), ...blocks, ...notes] })
  })
}
