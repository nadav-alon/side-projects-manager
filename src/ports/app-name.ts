declare const appNameBrand: unique symbol;

/**
 * The name of one app of a monorepo: the folder it lives in under `apps/`,
 * the name on a review ticket's `App: <name>` line, and the key of its series.
 *
 * Branded, so an arbitrary string cannot stand in for one. Values enter
 * through `appName` or `isAppName`, which are the only places the shape is
 * checked.
 */
export type AppName = string & { readonly [appNameBrand]: true };

/** Word characters, dot and hyphen, starting with a word character: never `.` or `..`. */
const APP_NAME = /^\w[\w.-]*$/;

/** Whether `value` is shaped like an app folder name. */
export function isAppName(value: string): value is AppName {
  return APP_NAME.test(value);
}

/** Narrows `value` to an `AppName`, throwing if it is not shaped like one. */
export function appName(value: string): AppName {
  if (!isAppName(value)) {
    throw new TypeError(`Not an app name: ${JSON.stringify(value)}`);
  }
  return value;
}
