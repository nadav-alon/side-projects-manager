import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { milliseconds } from "./ports/milliseconds.ts";
import { restartOnChange, watchTree } from "./restart-on-change.ts";

describe("watchTree", () => {
  it("sees a file replaced by a new file every time, not only the first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-tree-"));
    const target = join(dir, "page.ts");
    writeFileSync(target, "0");
    let changes = 0;
    const stop = watchTree(dir, () => (changes += 1), milliseconds(20));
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("watchTree after a directory is replaced", () => {
  it("sees changes inside a directory removed and re-added", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-tree-"));
    mkdirSync(join(dir, "sub"));
    let changes = 0;
    const stop = watchTree(dir, () => (changes += 1), milliseconds(20));
    try {
      rmSync(join(dir, "sub"), { recursive: true });
      mkdirSync(join(dir, "sub"));
      await wait(150);
      const before = changes;
      writeFileSync(join(dir, "sub", "page.ts"), "x");
      await wait(150);
      assert.ok(changes > before);
    } finally {
      stop();
    }
  });
});

describe("restartOnChange", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "restart-"));
    const log = join(dir, "log");
    writeFileSync(log, "");
    const script = join(dir, "run.mjs");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "start\\n");
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
setInterval(() => {}, 1000);
`,
    );
    const watched = join(dir, "src");
    mkdirSync(watched);
    writeFileSync(join(watched, "page.ts"), "0");
    const starts = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    const pull = (n: number) => {
      writeFileSync(join(watched, "incoming"), String(n));
      renameSync(join(watched, "incoming"), join(watched, "page.ts"));
    };
    return { script, watched, starts, pull };
  };

  it("runs a fresh child after each of two pulls in a row", async () => {
    const { script, watched, starts, pull } = setup();
    const stop = restartOnChange(script, watched, milliseconds(20));
    try {
      await wait(400);
      assert.equal(starts(), 1);
      pull(1);
      await wait(600);
      assert.equal(starts(), 2);
      pull(2);
      await wait(600);
      assert.equal(starts(), 3);
    } finally {
      stop();
    }
  });

  it("runs one child for changes landing while a restart is under way", async () => {
    const { script, watched, starts, pull } = setup();
    const stop = restartOnChange(script, watched, milliseconds(20));
    try {
      await wait(400);
      pull(1);
      await wait(100);
      pull(2);
      await wait(900);
      assert.equal(starts(), 2);
    } finally {
      stop();
    }
  });

  it("does not start a child after it is stopped", async () => {
    const { script, watched, starts, pull } = setup();
    const stop = restartOnChange(script, watched, milliseconds(20));
    await wait(400);
    pull(1);
    await wait(100);
    stop();
    await wait(600);
    assert.equal(starts(), 1);
  });
});
