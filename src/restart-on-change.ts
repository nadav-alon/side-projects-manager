import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, watch, type FSWatcher } from "node:fs";
import { join, sep } from "node:path";

import { milliseconds, type Milliseconds } from "./ports/milliseconds.ts";

/** How long changes must stay quiet before the program restarts: a pull writes many files at once. */
const SETTLE_MS: Milliseconds = milliseconds(200);

/**
 * Calls `onChange` after every burst of changes under `dir`, however many
 * there are. It watches each directory rather than each file, so a file git
 * replaces (a new file written in its place) is seen every time, which
 * `node --watch` and Node's recursive watch on Linux, both watching files,
 * do not. A directory removed and re-added is watched again. Returns a
 * function that stops watching.
 */
export function watchTree(dir: string, onChange: () => void, settleMs: Milliseconds = SETTLE_MS): () => void {
  let timer: NodeJS.Timeout | undefined;
  const watchers = new Map<string, FSWatcher>();
  // A directory git removed and re-added may reuse its inode, but its old watcher sees nothing:
  // an entry that changed in a directory is dropped, with anything beneath it, and found again.
  const unwatch = (path: string): void => {
    for (const [watched, watcher] of watchers) {
      if (watched === path || watched.startsWith(path + sep)) {
        watcher.close();
        watchers.delete(watched);
      }
    }
  };
  const watchDir = (path: string): void => {
    if (watchers.has(path)) {
      return;
    }
    let watcher: FSWatcher;
    try {
      watcher = watch(path, (_event, filename) => {
        if (filename !== null) {
          unwatch(join(path, filename.toString()));
        }
        watchSubdirectories(path);
        clearTimeout(timer);
        timer = setTimeout(onChange, settleMs);
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      unwatch(path);
    });
    watchers.set(path, watcher);
    watchSubdirectories(path);
  };
  const watchSubdirectories = (path: string): void => {
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        watchDir(join(path, entry.name));
      }
    }
  };
  watchDir(dir);
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers.values()) {
      watcher.close();
    }
  };
}

/**
 * Runs `node <script>` and restarts it after every change under `dir`, until
 * the returned function is called, which stops the watch and the program.
 * Changes landing while a restart is under way fold into it.
 */
export function restartOnChange(
  script: string,
  dir: string,
  settleMs: Milliseconds = SETTLE_MS,
): () => void {
  let child: ChildProcess | undefined;
  let stopped = false;
  let restarting = false;
  const start = (): void => {
    restarting = false;
    if (stopped) {
      return;
    }
    const next = spawn(process.execPath, [script], { stdio: "inherit" });
    next.on("error", (error) => {
      console.error(`Could not start ${script}: ${error.message}`);
    });
    child = next;
  };
  const restart = (): void => {
    if (restarting || stopped) {
      return;
    }
    const old = child;
    if (old === undefined || old.exitCode !== null || old.signalCode !== null) {
      start();
      return;
    }
    restarting = true;
    old.once("exit", start);
    old.kill();
  };
  start();
  const stopWatching = watchTree(dir, restart, settleMs);
  return () => {
    stopped = true;
    stopWatching();
    child?.kill();
  };
}
