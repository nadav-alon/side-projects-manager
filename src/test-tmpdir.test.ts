import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

const script = "scripts/with-test-tmpdir.sh";
const printTmpdir = ["node", "-e", "console.log(require('node:os').tmpdir())"];
const printExisting = [
  "node",
  "-e",
  "const os=require('node:os');console.log(os.tmpdir()+' '+require('node:fs').existsSync(os.tmpdir()))",
];

function testTmpdir(): string {
  return execFileSync(script, printTmpdir, { encoding: "utf8" }).trim();
}

// Starts the wrapper around a command that prints its directory, then lingers until `ms` pass.
function lingering(ms: number) {
  const child = spawn(
    script,
    [
      "node",
      "-e",
      `console.log(require('node:os').tmpdir());setTimeout(()=>{},${ms})`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const dir = new Promise<string>((resolve) => {
    child.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
  });
  const exit = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });
  return { child, dir, exit };
}

test("package.json's test script runs the suite through the wrapper", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: { test: string };
  };
  assert.ok(pkg.scripts.test.startsWith(`${script} `));
});

test("the command's os.tmpdir() is an existing directory of its own, not the host's", () => {
  const [dir, exists] = execFileSync(script, printExisting, { encoding: "utf8" })
    .trim()
    .split(" ");
  assert.equal(exists, "true");
  assert.notEqual(dir, tmpdir());
  assert.notEqual(dir, "/tmp");
});

test("the directory is removed once the command passes", () => {
  assert.equal(existsSync(testTmpdir()), false);
});

test("the directory is removed once the command fails, and its status is kept", () => {
  const result = spawnSync(
    script,
    ["node", "-e", "console.log(require('node:os').tmpdir()); process.exit(3)"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 3);
  assert.equal(existsSync(result.stdout.trim()), false);
});

test("no command is a usage error and runs nothing", () => {
  const result = spawnSync(script, [], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/);
});

test("the directory is removed after TERM, once the command has exited", async () => {
  const { child, dir, exit } = lingering(500);
  const path = await dir;
  child.kill("SIGTERM");
  assert.equal(await exit, 143);
  assert.equal(existsSync(path), false);
});

test("the directory is removed after INT, once the command has exited", async () => {
  const { child, dir, exit } = lingering(500);
  const path = await dir;
  child.kill("SIGINT");
  assert.equal(await exit, 130);
  assert.equal(existsSync(path), false);
});

test("two invocations at the same time each keep their directory past the other's exit", async () => {
  const a = lingering(300);
  const b = lingering(1500);
  const [dirA, dirB] = await Promise.all([a.dir, b.dir]);
  assert.notEqual(dirA, dirB);
  await a.exit;
  assert.equal(existsSync(dirA), false);
  assert.equal(existsSync(dirB), true);
  await b.exit;
  assert.equal(existsSync(dirB), false);
});
