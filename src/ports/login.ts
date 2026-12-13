declare const loginBrand: unique symbol;

/**
 * A GitHub account's login. Branded, so an arbitrary string cannot stand in
 * for one; values enter through `login` or `isLogin`, the only places the
 * shape is checked.
 */
export type Login = string & { readonly [loginBrand]: true };

/**
 * GitHub logins: alphanumerics and single interior hyphens, up to 39 chars,
 * with `[bot]` after an app's.
 */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\[bot\])?$/;

/** Whether `value` is shaped like a GitHub login. */
export function isLogin(value: string): value is Login {
  return LOGIN.test(value);
}

/** The constructor: narrows, or throws naming the offending value. */
export function login(value: string): Login {
  if (!isLogin(value)) {
    throw new Error(`Not a Login: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * GitHub's stand-in for an account since deleted: what a comment or review
 * whose `author` is `null` reads as.
 */
export const GHOST_LOGIN: Login = login("ghost");
