declare const effortLevelBrand: unique symbol;

/**
 * How much effort the agent CLI is to put into a run, as its `--effort` takes
 * it: one of the levels in `EFFORT_LEVELS`.
 *
 * Branded, because an effort level, a model name and a label are all strings,
 * and a run handed the wrong one fails only once the sandbox has started.
 * Values enter through `effortLevel` or `isEffortLevel`.
 */
export type EffortLevel = string & { readonly [effortLevelBrand]: true };

/** The levels the agent CLI's `--effort` accepts, lowest first. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Whether `value` is one of `EFFORT_LEVELS`. */
export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** Narrows `value` to an `EffortLevel`, throwing if it cannot be one. */
export function effortLevel(value: string): EffortLevel {
  if (!isEffortLevel(value)) {
    throw new TypeError(
      `Not an effort level, expected one of ${EFFORT_LEVELS.join(", ")}: ${JSON.stringify(value)}`,
    );
  }
  return value;
}
