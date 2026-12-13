import type { PromptOrigin } from 'claude-code'
import { expect, test, type TestBody } from 'claude-code/testing'

import { ISSUE_FIELDS } from './ticket.ts'

type On = Parameters<TestBody>[1]
type Run = { argv: string[] }

const ISSUE = JSON.stringify({ title: 'Add the thing', body: 'Build it.', labels: [{ name: 'enhancement' }, { name: 'size:M' }], state: 'OPEN' })

/** The argv `gh issue view` is run with, joined: the key an answer is given under. */
function viewKey(repo: string, n: number): string {
  return `gh issue view ${n} --repo ${repo} --json ${ISSUE_FIELDS}`
}

/** Stands for the engine beneath the mod: `gh` answers from `answers`, keyed by its argv joined (a ticket with no blockers needs no answer), and the prompt enters. */
function engine(on: On, answers: Record<string, { exitCode?: number; stdout?: string; stderr?: string }>): { runs: string[][] } {
  const seen = { runs: [] as string[][] }
  on('session.cwd', () => ({ value: '/work/repo' }) as never)
  on('process.run', (_$, e) => {
    const { argv } = e as unknown as Run
    seen.runs.push(argv)
    const unblocked = argv[1] === 'api' ? { stdout: '' } : { exitCode: 1, stderr: 'not found' }
    const answer = answers[argv.join(' ')] ?? unblocked
    return { value: { exitCode: 0, stdout: '', stderr: '', ...answer } } as never
  })
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
  return seen
}

const ACME_42 = {
  [viewKey('acme/pilot', 42)]: { stdout: ISSUE },
  'gh api --paginate repos/acme/pilot/issues/42/dependencies/blocked_by --jq .[] | select(.state == "open") | (.repository_url | sub(".*/repos/"; "")) + "#" + (.number | tostring)': {
    stdout: 'acme/pilot#7\n',
  },
}

test('a prompt naming owner/repo#n gets that ticket appended', async ($, on) => {
  engine(on, ACME_42)
  const entered = await $.prompt.submit({ text: 'Look at acme/pilot#42 please' })
  expect(entered.text).toBe('Look at acme/pilot#42 please')
  const context = entered.context?.join('\n') ?? ''
  expect(context).toMatch(/acme\/pilot#42: Add the thing/)
  expect(context).toMatch(/Labels: enhancement, size:M/)
  expect(context).toMatch(/Blocked by: acme\/pilot#7/)
  expect(context).toMatch(/Build it\./)
})

test('a prompt without a reference is untouched and asks the tracker nothing', async ($, on) => {
  const seen = engine(on, ACME_42)
  const entered = await $.prompt.submit({ text: 'Fix the build in foo#3, file.ts#5, src/a#b and issue 42' })
  expect(entered.context).toBeUndefined()
  expect(seen.runs.length).toBe(0)
})

test('a bare #n resolves against the session repo', async ($, on) => {
  const seen = engine(on, { 'gh repo view --json nameWithOwner --jq .nameWithOwner': { stdout: 'acme/pilot\n' }, ...ACME_42 })
  const entered = await $.prompt.submit({ text: 'Do #42 next' })
  expect(entered.context?.join('\n')).toMatch(/acme\/pilot#42: Add the thing/)
  expect(seen.runs.filter(argv => argv[1] === 'repo').length).toBe(1)
})

test('several references each get their context, up to a cap', async ($, on) => {
  const answers: Parameters<typeof engine>[1] = {}
  for (let n = 1; n <= 7; n++) {
    answers[viewKey('acme/pilot', n)] = {
      stdout: JSON.stringify({ title: `Ticket ${n}`, body: '', labels: [], state: 'OPEN' }),
    }
  }
  const seen = engine(on, answers)
  const entered = await $.prompt.submit({ text: 'acme/pilot#1 acme/pilot#2 acme/pilot#3 acme/pilot#4 acme/pilot#5 acme/pilot#6 acme/pilot#7' })
  const context = entered.context?.join('\n') ?? ''
  for (const n of [1, 2, 3, 4, 5]) expect(context).toMatch(new RegExp(`acme/pilot#${n}: Ticket ${n}`))
  expect(context).not.toMatch(/Ticket 6/)
  expect(seen.runs.some(argv => argv.includes('6') || argv.includes('7'))).toBe(false)
  expect(context).toMatch(/7 tickets named, the first 5 fetched/)
})

test('a reference that cannot be fetched leaves the prompt as typed, with a one-line note', async ($, on) => {
  const toasts: string[] = []
  engine(on, { ...ACME_42, [viewKey('acme/pilot', 9)]: { exitCode: 1, stderr: 'no such issue\nsecond line' } })
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined } as never
  })
  const entered = await $.prompt.submit({ text: 'acme/pilot#9 and acme/pilot#42' })
  expect(entered.text).toBe('acme/pilot#9 and acme/pilot#42')
  const context = entered.context ?? []
  expect(context.filter(block => block.includes('could not fetch acme/pilot#9: no such issue'))).toHaveLength(1)
  expect(context.join('\n')).not.toMatch(/second line/)
  expect(context.join('\n')).toMatch(/acme\/pilot#42: Add the thing/)
  expect(toasts.length).toBe(1)
})

test('a failing repo lookup gives one note and one toast for all the bare #n', async ($, on) => {
  const toasts: string[] = []
  const seen = engine(on, { 'gh repo view --json nameWithOwner --jq .nameWithOwner': { exitCode: 1, stderr: 'not a git repository' } })
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined } as never
  })
  const entered = await $.prompt.submit({ text: 'step #1, then #2 and #3' })
  expect(entered.text).toBe('step #1, then #2 and #3')
  expect(entered.context ?? []).toHaveLength(1)
  expect(entered.context?.[0]).toMatch(/could not fetch #1, #2, #3/)
  expect(toasts.length).toBe(1)
  expect(seen.runs.filter(argv => argv[1] === 'repo').length).toBe(1)
})

test('a bare #n and the same ticket spelled out are fetched once', async ($, on) => {
  const seen = engine(on, { 'gh repo view --json nameWithOwner --jq .nameWithOwner': { stdout: 'acme/pilot\n' }, ...ACME_42 })
  const entered = await $.prompt.submit({ text: '#42 is acme/pilot#42' })
  expect(entered.context ?? []).toHaveLength(1)
  expect(seen.runs.filter(argv => argv[1] === 'issue').length).toBe(1)
})

test('blockers failing keeps the ticket and says its blockers are unknown', async ($, on) => {
  engine(on, {
    [viewKey('acme/pilot', 42)]: { stdout: ISSUE },
    'gh api --paginate repos/acme/pilot/issues/42/dependencies/blocked_by --jq .[] | select(.state == "open") | (.repository_url | sub(".*/repos/"; "")) + "#" + (.number | tostring)': {
      exitCode: 1,
      stderr: 'forbidden',
    },
  })
  const entered = await $.prompt.submit({ text: 'acme/pilot#42' })
  const context = entered.context?.join('\n') ?? ''
  expect(context).toMatch(/acme\/pilot#42: Add the thing/)
  expect(context).toMatch(/Blocked by: unknown/)
})

const typedOrigins: [string, PromptOrigin | undefined][] = [
  ['no origin', undefined],
  ['composer', { kind: 'composer' }],
  ['unclassified', { kind: 'unclassified' }],
  ['channel', { kind: 'channel' }],
  ['bridge', { kind: 'bridge' }],
  ['sdk', { kind: 'sdk' }],
  ['plugin asUser', { kind: 'plugin', asUser: true }],
] as never
const otherOrigins: [string, PromptOrigin][] = [
  ['task-notification', { kind: 'task-notification' }],
  ['plugin without asUser', { kind: 'plugin' }],
  ['plugin asUser false', { kind: 'plugin', asUser: false }],
] as never

for (const [name, origin] of typedOrigins) {
  test(`a prompt from ${name} is the developer's own, its references read`, async ($, on) => {
    engine(on, ACME_42)
    const entered = await $.prompt.submit({ text: 'see acme/pilot#42', origin })
    expect(entered.context?.join('\n')).toMatch(/acme\/pilot#42: Add the thing/)
  })
}

for (const [name, origin] of otherOrigins) {
  test(`a prompt from ${name} is left alone, its references unread`, async ($, on) => {
    const seen = engine(on, ACME_42)
    const entered = await $.prompt.submit({ text: 'recipes #42 finished, see acme/pilot#42', origin })
    expect(entered.context).toBeUndefined()
    expect(seen.runs.length).toBe(0)
  })
}

const CLOSED = JSON.stringify({ title: 'Old', body: 'Do it.', labels: [], state: 'CLOSED' })

test('a closed ticket is not appended, says so, and its blockers are not asked for', async ($, on) => {
  const seen = engine(on, { [viewKey('acme/pilot', 42)]: { stdout: CLOSED } })
  const entered = await $.prompt.submit({ text: 'acme/pilot#42' })
  expect(entered.context).toEqual(['ticket-context: acme/pilot#42 is closed, not appended'])
  expect(seen.runs.some(argv => argv[1] === 'api')).toBe(false)
})

test('a closed ticket leaves its slot to an open one named later', async ($, on) => {
  const answers: Parameters<typeof engine>[1] = { [viewKey('acme/pilot', 1)]: { stdout: CLOSED } }
  for (let n = 2; n <= 7; n++) answers[viewKey('acme/pilot', n)] = { stdout: JSON.stringify({ title: `Ticket ${n}`, body: '', labels: [], state: 'OPEN' }) }
  engine(on, answers)
  const entered = await $.prompt.submit({ text: 'acme/pilot#1 acme/pilot#2 acme/pilot#3 acme/pilot#4 acme/pilot#5 acme/pilot#6 acme/pilot#7' })
  const context = entered.context?.join('\n') ?? ''
  for (const n of [2, 3, 4, 5, 6]) expect(context).toMatch(new RegExp(`acme/pilot#${n}: Ticket ${n}`))
  expect(context).not.toMatch(/Ticket 7/)
})

const VIEWER = { 'gh api user --jq .login': { stdout: 'nadav\n' } }
const authored = (login: string) => JSON.stringify({ title: 'Add the thing', body: 'Build it.', labels: [], state: 'OPEN', author: { login } })

test('a ticket the developer opened is headed with its repo, number and author, the text quoted', async ($, on) => {
  engine(on, { ...VIEWER, [viewKey('acme/pilot', 42)]: { stdout: authored('Nadav') } })
  const entered = await $.prompt.submit({ text: 'acme/pilot#42' })
  const context = entered.context?.join('\n') ?? ''
  expect(context).toMatch(/^Ticket acme\/pilot#42, opened by Nadav, the developer\./)
  expect(context).toMatch(/<quoted-issue-text>\nacme\/pilot#42: Add the thing\n\nBuild it\.\n<\/quoted-issue-text>/)
})

test('a ticket another author opened says it is not the developer', async ($, on) => {
  engine(on, { ...VIEWER, [viewKey('acme/pilot', 42)]: { stdout: authored('mallory') } })
  const entered = await $.prompt.submit({ text: 'acme/pilot#42' })
  expect(entered.context?.join('\n')).toMatch(/^Ticket acme\/pilot#42, opened by mallory, not the developer\./)
})

test('a ticket is not presented unmarked when the developer cannot be looked up', async ($, on) => {
  engine(on, { [viewKey('acme/pilot', 42)]: { stdout: authored('mallory') } })
  const entered = await $.prompt.submit({ text: 'acme/pilot#42' })
  expect(entered.context?.join('\n')).toMatch(/^Ticket acme\/pilot#42, opened by mallory, developer unknown\./)
})

test('a ticket without an author says so', async ($, on) => {
  engine(on, { ...VIEWER, [viewKey('acme/pilot', 42)]: { stdout: JSON.stringify({ title: 'T', body: 'b', labels: [], state: 'OPEN' }) } })
  const entered = await $.prompt.submit({ text: 'acme/pilot#42' })
  expect(entered.context?.join('\n')).toMatch(/^Ticket acme\/pilot#42, author unknown\./)
})

test('the developer is looked up once across several tickets, even when the lookup fails', async ($, on) => {
  const answers: Parameters<typeof engine>[1] = {}
  for (const n of [1, 2, 3]) answers[viewKey('acme/pilot', n)] = { stdout: authored('mallory') }
  const seen = engine(on, answers)
  await $.prompt.submit({ text: 'acme/pilot#1 acme/pilot#2 acme/pilot#3' })
  expect(seen.runs.filter(argv => argv[1] === 'api' && argv[2] === 'user').length).toBe(1)
})
