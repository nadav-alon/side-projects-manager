import assert from "node:assert/strict";
import { mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { watchTree } from "./restart-on-change.ts";

describe("watchTree", () => {
  it("sees a file replaced by a new file every time, not only the first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-tree-"));
    const target = join(dir, "page.ts");
    writeFileSync(target, "0");
    let changes = 0;
    const stop = watchTree(dir, () => (changes += 1), 20);
    try {
      for (let pull = 1; pull <= 3; pull += 1) {
        writeFileSync(join(dir, "incoming"), String(pull));
        renameSync(join(dir, "incoming"), target);
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(changes, pull);
      }
    } finally {
      stop();
    }
  });
});
