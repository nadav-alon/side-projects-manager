import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

/** How long changes must stay quiet before the program restarts: a pull writes many files at once. */
const SETTLE_MS = 200;

/**
 * Calls `onChange` after every burst of changes under `dir`, however many
 * there are. It watches each directory rather than each file, so a file git
 * replaces (a new file written in its place) is seen every time, which
 * `node --watch` and Node's recursive watch on Linux, both watching files,
 * do not. Returns a function that stops watching.
 */
export function watchTree(dir: string, onChange: () => void, settleMs: number = SETTLE_MS): () => void {
  let timer: NodeJS.Timeout | undefined;
  const watchers = new Map<string, FSWatcher>();
  const watchDir = (path: string): void => {
    if (watchers.has(path)) {
      return;
    }
    let watcher: FSWatcher;
    try {
      watcher = watch(path, () => {
        watchSubdirectories(path);
        clearTimeout(timer);
        timer = setTimeout(onChange, settleMs);
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      watcher.close();
      watchers.delete(path);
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
 */
export function restartOnChange(script: string, dir: string): () => void {
  let child: ChildProcess | undefined;
  const start = (): void => {
    child = spawn(process.execPath, [script], { stdio: "inherit" });
  };
  const restart = (): void => {
    const old = child;
    if (old === undefined || old.exitCode !== null) {
      start();
      return;
    }
    old.once("exit", start);
    old.kill();
  };
  start();
  const stopWatching = watchTree(dir, restart);
  return () => {
    stopWatching();
    child?.kill();
  };
}
