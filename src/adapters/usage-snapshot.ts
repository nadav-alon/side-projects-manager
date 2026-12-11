// The usage snapshot: `usage.json` in the manager home, the newest provider usage observed for each
// window (CONTEXT.md: Usage snapshot). Several writers record into it, so a write merges.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { type EpochMilliseconds, isEpochMilliseconds } from "../ports/epoch-milliseconds.ts";
import { type EpochSeconds, isEpochSeconds } from "../ports/epoch-seconds.ts";
import { isUsedPercentage, type UsedPercentage } from "../ports/used-percentage.ts";

export const USAGE_WINDOWS = ["fiveHour", "weekly"] as const;
export type UsageWindow = (typeof USAGE_WINDOWS)[number];

/** One window's provider usage; `resetsAt` is epoch seconds, `observedAt` epoch milliseconds. */
export interface UsageObservation {
  usedPercentage: UsedPercentage;
  resetsAt: EpochSeconds;
  observedAt: EpochMilliseconds;
}

/** A window absent from the snapshot has never been observed. */
export type UsageSnapshot = Partial<Record<UsageWindow, UsageObservation>>;

const USAGE_FILE = "usage.json";

function isObservation(value: unknown): value is UsageObservation {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["usedPercentage"] === "number" &&
    isUsedPercentage(v["usedPercentage"]) &&
    typeof v["resetsAt"] === "number" &&
    isEpochSeconds(v["resetsAt"]) &&
    typeof v["observedAt"] === "number" &&
    isEpochMilliseconds(v["observedAt"])
  );
}

/**
 * Per window, the observation with the latest `observedAt` wins; a window missing from `incoming`
 * keeps the stored one, and a tie keeps the stored one. An incoming observation that repeats the
 * stored `usedPercentage` and `resetsAt` also keeps the stored one, so `observedAt` marks when the
 * values last changed, not when they were last handed in.
 */
export function mergeUsage(stored: UsageSnapshot, incoming: UsageSnapshot): UsageSnapshot {
  const merged: UsageSnapshot = {};
  for (const window of USAGE_WINDOWS) {
    const old = stored[window];
    const next = incoming[window];
    const repeats =
      old !== undefined && next !== undefined && next.usedPercentage === old.usedPercentage && next.resetsAt === old.resetsAt;
    const winner = next !== undefined && !repeats && (old === undefined || next.observedAt > old.observedAt) ? next : old;
    if (winner !== undefined) merged[window] = winner;
  }
  return merged;
}

/** The stored snapshot; empty when the file is missing or unreadable, and malformed windows are dropped. */
export function readUsageSnapshot(home: string): UsageSnapshot {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(home, USAGE_FILE), "utf8"));
    const snapshot: UsageSnapshot = {};
    if (typeof parsed !== "object" || parsed === null) return snapshot;
    for (const window of USAGE_WINDOWS) {
      const observation = (parsed as Record<string, unknown>)[window];
      if (isObservation(observation)) snapshot[window] = observation;
    }
    return snapshot;
  } catch {
    return {};
  }
}

/** Merges `incoming` into `usage.json`; an `incoming` with no window writes nothing. */
export function recordUsage(home: string, incoming: UsageSnapshot): void {
  if (USAGE_WINDOWS.every((window) => incoming[window] === undefined)) return;
  const merged = mergeUsage(readUsageSnapshot(home), incoming);
  mkdirSync(home, { recursive: true });
  const target = path.join(home, USAGE_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(merged, null, 2));
  renameSync(temporary, target);
}
