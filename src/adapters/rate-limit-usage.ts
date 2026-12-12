// Reads provider usage out of a `claude --output-format stream-json` stream's `rate_limit_event`
// lines. The shape is the one captured in `fixtures/rate-limit-event.jsonl`.

import { isEpochMilliseconds } from "../ports/epoch-milliseconds.ts";
import { isEpochSeconds } from "../ports/epoch-seconds.ts";
import { isUsedPercentage } from "../ports/used-percentage.ts";
import type { UsageSnapshot, UsageWindow } from "./usage-snapshot.ts";

/** The stream's name for each window under `rate_limit_info.unifiedWindows`. */
const STREAM_WINDOWS: Record<UsageWindow, string> = { fiveHour: "five_hour", weekly: "seven_day" };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * The usage one stream line reports: each window it gives a utilization (a 0–1 fraction) and a
 * reset for, observed at the event's `written_at`. Empty for any other line, or an event that
 * names no usable window.
 */
export function usageFromStreamLine(line: string): UsageSnapshot {
  if (!line.includes('"rate_limit_event"')) return {};
  let event: Record<string, unknown> | undefined;
  try {
    event = record(JSON.parse(line));
  } catch {
    return {};
  }
  if (event?.["type"] !== "rate_limit_event") return {};
  const windows = record(record(event["rate_limit_info"])?.["unifiedWindows"]);
  const written = typeof event["written_at"] === "string" ? Date.parse(event["written_at"]) : NaN;
  if (windows === undefined || !isEpochMilliseconds(written)) return {};
  const usage: UsageSnapshot = {};
  for (const [window, name] of Object.entries(STREAM_WINDOWS) as [UsageWindow, string][]) {
    const reported = record(windows[name]);
    const utilization = reported?.["utilization"];
    const resetsAt = reported?.["resetsAt"];
    if (typeof utilization !== "number" || typeof resetsAt !== "number") continue;
    const percentage = utilization * 100;
    if (isUsedPercentage(percentage) && isEpochSeconds(resetsAt)) {
      usage[window] = { usedPercentage: percentage, resetsAt, observedAt: written };
    }
  }
  return usage;
}
