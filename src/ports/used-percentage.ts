declare const usedPercentageBrand: unique symbol;

/** How much of a usage window the provider reports spent, from 0 to 100 (not a 0–1 fraction). */
export type UsedPercentage = number & { readonly [usedPercentageBrand]: true };

/** Whether `value` is a percentage: finite, from 0 to 100. */
export function isUsedPercentage(value: number): value is UsedPercentage {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

/** Narrows `value` to `UsedPercentage`, throwing if it is not one. */
export function usedPercentage(value: number): UsedPercentage {
  if (!isUsedPercentage(value)) throw new TypeError(`Not a percentage from 0 to 100: ${value}`);
  return value;
}
