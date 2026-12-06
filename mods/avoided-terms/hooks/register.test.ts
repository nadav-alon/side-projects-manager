import { expect, test, type TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]

const CWD = '/work/repo'
const CONTEXT = '**Invocation**:\nOne firing of the loop.\n_Avoid_: run\n'

/** Stands for the engine beneath the mod: the session's CONTEXT.md names `run` as avoided, and a write succeeds. */
function engine(on: On): void {
  on('session.cwd', () => ({ value: CWD }) as never)
  on('fs.read', (_$, e) => ((e as unknown as { path: string }).path === `${CWD}/CONTEXT.md` ? { value: CONTEXT } : { error: 'not found' }) as never)
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as never)
  on('tool.call', { tool: 'Write' }, () => ({ result: { type: 'create' }, isError: false }) as never)
}

test('a write inside the session repo that uses an avoided term gets a note', async ($, on) => {
  engine(on)
  const ran = await $.tool.call({ tool: 'Write', file_path: `${CWD}/docs/a.md`, content: 'Every run counts.' })
  expect(ran.context?.join('\n')).toMatch(/"run"/)
})

test('a write outside the session repo gets no note', async ($, on) => {
  engine(on)
  const ran = await $.tool.call({ tool: 'Write', file_path: '/tmp/a.md', content: 'Every run counts.' })
  expect(ran.context).toBeUndefined()
})
