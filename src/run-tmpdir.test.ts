import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

const script = "scripts/with-run-tmpdir.sh";
const printTmpdir = ["node", "-e", "console.log(require('node:os').tmpdir())"];

function runTmpdir(): string {
  return execFileSync(script, printTmpdir, { encoding: "utf8" }).trim();
}

test("the command's os.tmpdir() is a directory made for that run", () => {
  const dir = runTmpdir();
  assert.notEqual(dir, tmpdir());
});

test("the run's directory is removed once the command passes", () => {
  assert.equal(existsSync(runTmpdir()), false);
});

test("the run's directory is removed once the command fails, and its status is kept", () => {
  const result = spawnSync(
    script,
    ["node", "-e", "console.log(require('node:os').tmpdir()); process.exit(3)"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 3);
  assert.equal(existsSync(result.stdout.trim()), false);
});

test("two runs get different directories", () => {
  assert.notEqual(runTmpdir(), runTmpdir());
});
