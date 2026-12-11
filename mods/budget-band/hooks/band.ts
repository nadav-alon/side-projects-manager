declare const percentBrand: unique symbol
declare const epochSecondsBrand: unique symbol
declare const epochMsBrand: unique symbol

/** A percentage of a window's allowance, 0 to 100 and possibly fractional. */
export type Percent = number & { readonly [percentBrand]: true }
/** A moment as seconds since the epoch. */
export type EpochSeconds = number & { readonly [epochSecondsBrand]: true }
/** A moment as milliseconds since the epoch. */
export type EpochMs = number & { readonly [epochMsBrand]: true }

export function isPercent(value: number): value is Percent {
  return Number.isFinite(value)
}
export function isEpochSeconds(value: number): value is EpochSeconds {
  return Number.isFinite(value)
}
export function isEpochMs(value: number): value is EpochMs {
  return Number.isFinite(value)
}

/** The constructors: narrow, or throw naming the offending value. */
export function percent(value: number): Percent {
  if (!isPercent(value)) throw new Error(`Not a Percent: ${value}`)
  return value
}
export function epochSeconds(value: number): EpochSeconds {
  if (!isEpochSeconds(value)) throw new Error(`Not EpochSeconds: ${value}`)
  return value
}
export function epochMs(value: number): EpochMs {
  if (!isEpochMs(value)) throw new Error(`Not EpochMs: ${value}`)
  return value
}

/** One window of the usage snapshot, as `usage.json` records it: `resetsAt` in epoch seconds, `observedAt` in epoch milliseconds. */
export interface WindowUsage {
  usedPercentage: Percent
  resetsAt: EpochSeconds
  observedAt: EpochMs
}

/** The usage snapshot's windows; one never observed is absent. */
export interface UsageSnapshot {
  fiveHour?: WindowUsage
  weekly?: WindowUsage
}

/** What the band draws for one window: its text and the colour behind it. */
export interface Segment {
  key: (typeof WINDOWS)[number]["key"]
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
  const { usedPercentage, resetsAt, observedAt } = v
  return (
    typeof usedPercentage === 'number' &&
    isPercent(usedPercentage) &&
    typeof resetsAt === 'number' &&
    isEpochSeconds(resetsAt) &&
    typeof observedAt === 'number' &&
    isEpochMs(observedAt)
  )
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

/** A span in whole units of the two largest that fit: `3d 4h`, `2h 10m`, `45m`. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

function colorOf(percent: Percent): Segment['color'] {
  return percent >= RED_AT ? 'red' : percent >= AMBER_AT ? 'yellow' : 'green'
}

/** The band's segment for one window at `now` (epoch milliseconds). */
export function windowSegment(key: Segment['key'], label: string, usage: WindowUsage | undefined, now: EpochMs): Segment {
  if (usage === undefined) return { key, text: ` ${label}: — `, color: 'green' }
  const age = now - usage.observedAt
  const marker = age > STALE_AFTER_MS ? ` (${formatDuration(age)} old)` : ''
  const untilMs = usage.resetsAt * 1000 - now
  if (untilMs <= 0) return { key, text: ` ${label}: 0% · reset${marker} `, color: 'green' }
  const shown = Math.round(usage.usedPercentage)
  return { key, text: ` ${label}: ${shown}% · ${formatDuration(untilMs)}${marker} `, color: colorOf(usage.usedPercentage) }
}

/** The band's segments, the 5-hour window then the weekly one. */
export function bandSegments(snapshot: UsageSnapshot, now: EpochMs): Segment[] {
  return WINDOWS.map(({ key, label }) => windowSegment(key, label, snapshot[key], now))
}
