declare const epochSecondsBrand: unique symbol;

/** An instant as seconds since the Unix epoch, as the provider reports a window's reset. */
export type EpochSeconds = number & { readonly [epochSecondsBrand]: true };

/**
 * Whether `value` is an instant in seconds: finite, 0 or greater. Fractions are allowed, unlike
 * `isEpochMilliseconds`, because the provider may report a reset with fractional seconds.
 */
export function isEpochSeconds(value: number): value is EpochSeconds {
  return Number.isFinite(value) && value >= 0;
}

/** Narrows `value` to `EpochSeconds`, throwing if it is not one. */
export function epochSeconds(value: number): EpochSeconds {
  if (!isEpochSeconds(value)) throw new TypeError(`Not an instant in epoch seconds: ${value}`);
  return value;
}
