/** One window of the usage snapshot, as `usage.json` records it: `resetsAt` in epoch seconds, `observedAt` in epoch milliseconds. */
export interface WindowUsage {
  usedPercentage: number
  resetsAt: number
  observedAt: number
}

/** The usage snapshot's windows; one never observed is absent. */
export interface UsageSnapshot {
  fiveHour?: WindowUsage
  weekly?: WindowUsage
}

/** What the band draws for one window: its text and the colour behind it. */
export interface Segment {
  text: string
  color: 'green' | 'yellow' | 'red'
}

const WINDOWS = [
  { key: 'fiveHour', label: '5h' },
  { key: 'weekly', label: 'week' },
] as const

/** A snapshot observed longer ago than this is marked with its age. */
const STALE_AFTER_MS = 15 * 60_000

/** The percentage at which a window turns amber, and the one at which it turns red. */
const AMBER_AT = 75
const RED_AT = 90

function isWindowUsage(value: unknown): value is WindowUsage {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v['usedPercentage'] === 'number' && typeof v['resetsAt'] === 'number' && typeof v['observedAt'] === 'number'
}

/** The snapshot in `text`; a window that is malformed is dropped, and text that is not a snapshot is empty. */
export function parseUsageSnapshot(text: string): UsageSnapshot {
  try {
    const parsed: unknown = JSON.parse(text)
    const snapshot: UsageSnapshot = {}
    if (typeof parsed !== 'object' || parsed === null) return snapshot
    for (const { key } of WINDOWS) {
      const window = (parsed as Record<string, unknown>)[key]
      if (isWindowUsage(window)) snapshot[key] = window
    }
    return snapshot
  } catch {
    return {}
  }
}

/** Time left in whole units of the two largest that fit: `3d 4h`, `2h 10m`, `45m`. */
export function untilReset(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

function colorOf(percent: number): Segment['color'] {
  return percent >= RED_AT ? 'red' : percent >= AMBER_AT ? 'yellow' : 'green'
}

/** The band's segment for one window at `now` (epoch milliseconds). */
export function windowSegment(label: string, usage: WindowUsage | undefined, now: number): Segment {
  if (usage === undefined) return { text: ` ${label}: — `, color: 'green' }
  const age = now - usage.observedAt
  const marker = age > STALE_AFTER_MS ? ` (${untilReset(age)} old)` : ''
  const untilMs = usage.resetsAt * 1000 - now
  if (untilMs <= 0) return { text: ` ${label}: 0% · reset${marker} `, color: 'green' }
  const percent = Math.round(usage.usedPercentage)
  return { text: ` ${label}: ${percent}% · ${untilReset(untilMs)}${marker} `, color: colorOf(percent) }
}

/** The band's segments, the 5-hour window then the weekly one. */
export function bandSegments(snapshot: UsageSnapshot, now: number): Segment[] {
  return WINDOWS.map(({ key, label }) => windowSegment(label, snapshot[key], now))
}
