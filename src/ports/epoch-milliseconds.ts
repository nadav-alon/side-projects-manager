declare const epochMillisecondsBrand: unique symbol;

/** An instant as milliseconds since the Unix epoch, as `Date.now()` returns it. */
export type EpochMilliseconds = number & { readonly [epochMillisecondsBrand]: true };

/** Whether `value` is an instant in milliseconds: a whole number, 0 or greater. */
export function isEpochMilliseconds(value: number): value is EpochMilliseconds {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Narrows `value` to `EpochMilliseconds`, throwing if it is not one. */
export function epochMilliseconds(value: number): EpochMilliseconds {
  if (!isEpochMilliseconds(value)) throw new TypeError(`Not an instant in epoch milliseconds: ${value}`);
  return value;
}
