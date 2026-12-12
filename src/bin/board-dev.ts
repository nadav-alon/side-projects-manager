#!/usr/bin/env node
import { fileURLToPath } from "node:url";

import { restartOnChange } from "../restart-on-change.ts";

/** Runs the board, and restarts it whenever a pull or an edit changes the source. */
const stop = restartOnChange(
  fileURLToPath(new URL("./board.ts", import.meta.url)),
  fileURLToPath(new URL("..", import.meta.url)),
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stop();
    process.exit(0);
  });
}
