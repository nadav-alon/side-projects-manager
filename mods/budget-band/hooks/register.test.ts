import type { RenderElement } from 'claude-code'
import { epochMs, epochSeconds, percent } from './band'
import { expect, mock, test, type TestBody } from 'claude-code/testing'

const ABOVE_PROMPT = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 1, bodyColumns: 80, scroll: { offset: 0, bodyRows: 1 }, view: {} },
} as const

type On = Parameters<TestBody>[1]

const NOW = epochMs(Date.parse('2026-10-30T12:00:00Z'))

/** Stands for the engine beneath the mod: a manager home holding `files`, and a band already drawn when `drawn`; the shell reports `managerHome` as `SIDE_PROJECTS_MANAGER_HOME` (empty when unset) and `configDir` as the Claude config directory. */
function engine(on: On, files: Record<string, string>, drawn = false, { managerHome = '', configDir = '', reads = [] as string[] } = {}): void {
  mock.clock(on, { now: NOW })
  on('process.run', (_$, { argv }) => {
    if (argv[0] !== 'sh') return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    if (argv[2]?.includes('SIDE_PROJECTS_MANAGER_HOME')) return { value: { exitCode: 0, stdout: managerHome, stderr: '' } } as never
    return { value: { exitCode: 0, stdout: configDir, stderr: '' } } as never
  })
  on('fs.read', (_$, e) => {
    reads.push(e.path)
    const text = Object.entries(files).find(([name]) => e.path.endsWith(`/${name}`))?.[1]
    if (text === undefined) return { deny: `ENOENT: ${e.path}` } as never
    return { value: text } as never
  })
  on('ui.render', ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    return h(Box, {}, drawn ? h(Text, {}, ' grill: acme/pilot#42 ') : undefined) as RenderElement
  })
}

const NOW_SECONDS = epochSeconds(NOW / 1000)
const MINUTE = 60_000
const HOUR = 3_600_000

const window = (usedPercentage: number, resetsInMs: number, observedAgoMs = 0) => ({
  usedPercentage: percent(usedPercentage),
  resetsAt: epochSeconds(NOW_SECONDS + resetsInMs / 1000),
  observedAt: epochMs(NOW - observedAgoMs),
})

const usage = (fiveHour?: object, weekly?: object) => JSON.stringify({ fiveHour, weekly })

async function band($: Parameters<TestBody>[0]) {
  const ui = await $.ui.mount({ plugin: 'budget-band', surface: 'terminal', ...ABOVE_PROMPT })
  const texts = await ui.findAll({ type: 'Text' })
  return texts.map(t => ({ text: t.text.trim(), color: t.props.backgroundColor }))
}

test('a fresh snapshot shows both windows with their time to reset', async ($, on) => {
  engine(on, { 'usage.json': usage(window(30, 2 * HOUR + 10 * MINUTE), window(40, 72 * HOUR + 4 * HOUR)) })
  expect(await band($)).toEqual([
    { text: '5h: 30% · 2h 10m', color: 'green' },
    { text: 'week: 40% · 3d 4h', color: 'green' },
  ])
})

test('a window turns amber at 75% and red at 90%', async ($, on) => {
  const files = { 'usage.json': usage(window(74, HOUR), window(75, HOUR)) }
  engine(on, files)
  expect((await band($)).map(s => s.color)).toEqual(['green', 'yellow'])

  files['usage.json'] = usage(window(89, HOUR), window(90, HOUR))
  expect((await band($)).map(s => s.color)).toEqual(['yellow', 'red'])
})

test('a window turns amber and red on the provider value, not its rounded display', async ($, on) => {
  engine(on, { 'usage.json': usage(window(74.6, HOUR), window(89.5, HOUR)) })
  expect(await band($)).toMatchObject([
    { text: '5h: 75% · 1h 0m', color: 'green' },
    { text: 'week: 90% · 1h 0m', color: 'yellow' },
  ])
})

test('a snapshot older than 15 minutes is marked with its age', async ($, on) => {
  engine(on, { 'usage.json': usage(window(30, HOUR, 15 * MINUTE), window(40, HOUR, 20 * MINUTE)) })
  expect((await band($)).map(s => s.text)).toEqual(['5h: 30% · 1h 0m', 'week: 40% · 1h 0m (20m old)'])
})

test('a window past its reset reads 0% · reset', async ($, on) => {
  engine(on, { 'usage.json': usage(window(95, -MINUTE), window(40, HOUR)) })
  expect(await band($)).toEqual([
    { text: '5h: 0% · reset', color: 'green' },
    { text: 'week: 40% · 1h 0m', color: 'green' },
  ])
})

test('a missing or unreadable snapshot reads —', async ($, on) => {
  const files: Record<string, string> = {}
  engine(on, files)
  expect((await band($)).map(s => s.text)).toEqual(['5h: —', 'week: —'])

  files['usage.json'] = '{ not json'
  expect((await band($)).map(s => s.text)).toEqual(['5h: —', 'week: —'])
})

test('the band shows no percentage derived from the ledger and the allowance', async ($, on) => {
  const ledger = JSON.stringify({ projects: { 'acme/pilot': { runs: [{ at: '2026-10-30T10:00:00Z', tokensUsed: 3_000_000 }] } } })
  engine(on, { 'state.json': ledger, 'budget.json': '{"fiveHourAllowance":10000000}', 'usage.json': usage(window(12, HOUR), window(13, HOUR)) })
  expect((await band($)).map(s => s.text)).toEqual(['5h: 12% · 1h 0m', 'week: 13% · 1h 0m'])
})

test('a band drawn beneath it still draws', async ($, on) => {
  engine(on, { 'usage.json': usage(window(30, HOUR), window(40, HOUR)) }, true)
  const ui = await $.ui.mount({ plugin: 'budget-band', surface: 'terminal', ...ABOVE_PROMPT })
  expect((await ui.find({ type: 'Text', text: /5h/ }))?.text.trim()).toBe('5h: 30% · 1h 0m')
  expect((await ui.find({ type: 'Text', text: /grill/ }))?.text.trim()).toBe('grill: acme/pilot#42')
})

test('the band reads the manager home from SIDE_PROJECTS_MANAGER_HOME when it is set', async ($, on) => {
  const reads: string[] = []
  engine(on, { 'usage.json': usage(window(30, HOUR)) }, false, { managerHome: '/elsewhere/home', reads })
  await band($)
  expect(reads).toContain('/elsewhere/home/usage.json')
})
