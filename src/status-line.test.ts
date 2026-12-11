import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { tempHome } from "./testing/index.ts";

const script = path.resolve(import.meta.dirname, "..", "scripts", "status-line.ts");

const ESC = "\u001b";
const input = (sessionName?: string) =>
  JSON.stringify({
    ...(sessionName !== undefined && { session_name: sessionName }),
    cwd: "/nowhere/pilot",
    model: { display_name: "Opus" },
    cost: { total_cost_usd: 1.234 },
  });

function render(home: string, stdin: string): string {
  return execFileSync(process.execPath, [script], {
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, SIDE_PROJECTS_MANAGER_HOME: home },
  }).trimEnd();
}

const closedRecord = {
  openedAt: "2026-01-01T00:00:00.000Z",
  process: 1,
  closedAt: "2026-01-01T00:05:00.000Z",
  outcome: "dry-queue",
  projects: [],
};

async function writeJournal(home: string, records: unknown[]): Promise<void> {
  await writeFile(path.join(home, "journal.json"), JSON.stringify({ records }));
}

describe("the status line", () => {
  for (const [mode, colour] of [
    ["grilling", "35"],
    ["grill-me", "35"],
    ["standup", "36"],
    ["triage", "33"],
    ["wayfinder", "32"],
  ] as const) {
    it(`badges a ${mode} session in colour ${colour}`, async () => {
      const line = render(await tempHome("status-line"), input(`${mode}: owner/pilot`));

      assert.equal(line, `${ESC}[${colour}m${mode}${ESC}[0m pilot Opus $1.23`);
    });
  }

  it("shows no badge for a title whose mode is not one of the hook's", async () => {
    assert.equal(render(await tempHome("status-line"), input("grill: owner/pilot#4")), "pilot Opus $1.23");
  });

  it("shows no badge for an untitled session", async () => {
    assert.equal(render(await tempHome("status-line"), input()), "pilot Opus $1.23");
  });

  it("appends halted when the halt file exists", async () => {
    const home = await tempHome("status-line");
    await writeFile(path.join(home, "halt"), "");

    assert.equal(render(home, input()), "pilot Opus $1.23 halted");
  });

  const openRecord = (process: number, runs?: unknown[]) => ({
    openedAt: new Date(Date.now() - 50 * 60_000).toISOString(),
    process,
    ...(runs !== undefined && { runs }),
  });
  const run = {
    kind: "implementation",
    repo: "owner/pilot",
    number: 7,
    startedAt: new Date(Date.now() - 40 * 60_000 - 5_000).toISOString(),
    transcriptDirectory: "/tmp/transcripts/work-abc",
  };

  it("names the in-flight run and its minutes", async () => {
    const home = await tempHome("status-line");
    await writeJournal(home, [
      closedRecord,
      openRecord(process.pid, [run]),
    ]);

    assert.equal(render(home, input()), "pilot Opus $1.23 in flight: owner/pilot#7 (40 min)");
  });

  it("shows nothing for an open record with no runs, the loop between runs", async () => {
    const home = await tempHome("status-line");
    await writeJournal(home, [openRecord(process.pid)]);

    assert.equal(render(home, input()), "pilot Opus $1.23");
  });

  it("shows nothing for an open record whose process has died", async () => {
    const home = await tempHome("status-line");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeJournal(home, [openRecord(dead, [run])]);

    assert.equal(render(home, input()), "pilot Opus $1.23");
  });

  it("reuses the loop's part for a minute", async () => {
    const home = await tempHome("status-line");
    await writeFile(path.join(home, "halt"), "");
    render(home, input());
    await rm(path.join(home, "halt"));

    assert.equal(render(home, input()), "pilot Opus $1.23 halted");
  });

  it("is idle when every record is closed", async () => {
    const home = await tempHome("status-line");
    await writeJournal(home, [
      closedRecord,
    ]);

    assert.equal(render(home, input()), "pilot Opus $1.23");
  });

  it("leaves the loop part blank when the home does not exist", async () => {
    const home = path.join(await tempHome("status-line"), "missing");

    assert.equal(render(home, input()), "pilot Opus $1.23");
  });

  it("leaves the loop part blank when the journal will not parse", async () => {
    const home = await tempHome("status-line");
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, "journal.json"), "{ not json");

    assert.equal(render(home, input()), "pilot Opus $1.23");
  });
});

describe("the status line's usage snapshot", () => {
  const withLimits = JSON.stringify({
    cwd: "/nowhere/pilot",
    model: { display_name: "Opus" },
    cost: { total_cost_usd: 1.234 },
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: 1_800_000_000 },
      seven_day: { used_percentage: 41, resets_at: 1_800_500_000 },
    },
  });

  it("records both windows in usage.json", async () => {
    const home = await tempHome("status-line");
    const before = Date.now();
    render(home, withLimits);
    const stored = JSON.parse(await readFile(path.join(home, "usage.json"), "utf8"));
    assert.equal(stored.fiveHour.usedPercentage, 23.5);
    assert.equal(stored.fiveHour.resetsAt, 1_800_000_000);
    assert.ok(stored.fiveHour.observedAt >= before);
    assert.equal(stored.weekly.usedPercentage, 41);
    assert.equal(stored.weekly.resetsAt, 1_800_500_000);
  });

  it("keeps observedAt when the same input is handed in again", async () => {
    const home = await tempHome("status-line");
    render(home, withLimits);
    const first = JSON.parse(await readFile(path.join(home, "usage.json"), "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    render(home, withLimits);
    const second = JSON.parse(await readFile(path.join(home, "usage.json"), "utf8"));
    assert.deepEqual(second, first);
  });

  it("leaves a stored window unchanged when the input lacks it, lacks rate_limits, or misshapes it", async () => {
    const home = await tempHome("status-line");
    const file = path.join(home, "usage.json");
    const withOnly = (rate_limits: unknown) => JSON.stringify({ cwd: "/nowhere/pilot", rate_limits });
    render(home, withLimits);
    await new Promise((resolve) => setTimeout(resolve, 20));
    render(home, withOnly({ five_hour: { used_percentage: 99, resets_at: 1_800_000_000 } }));
    const afterOne = JSON.parse(await readFile(file, "utf8"));
    assert.equal(afterOne.fiveHour.usedPercentage, 99);
    assert.equal(afterOne.weekly.usedPercentage, 41);
    const snapshot = await readFile(file, "utf8");
    for (const stdin of [
      input(),
      withOnly({}),
      withOnly({ five_hour: { used_percentage: "7", resets_at: 1 }, seven_day: { used_percentage: null, resets_at: 1 } }),
      withOnly({ five_hour: { used_percentage: 7 }, seven_day: { resets_at: 1 } }),
    ]) {
      render(home, stdin);
      assert.equal(await readFile(file, "utf8"), snapshot);
    }
  });

  it("leaves out a window whose percentage is above 100 or whose reset is negative", async () => {
    const home = await tempHome("status-line");
    render(
      home,
      JSON.stringify({
        cwd: "/nowhere/pilot",
        rate_limits: {
          five_hour: { used_percentage: 101, resets_at: 1_800_000_000 },
          seven_day: { used_percentage: 41, resets_at: -1 },
        },
      }),
    );
    await assert.rejects(readFile(path.join(home, "usage.json")));
  });

  it("writes nothing without rate_limits", async () => {
    const home = await tempHome("status-line");
    render(home, input());
    await assert.rejects(readFile(path.join(home, "usage.json")));
  });

  it("prints the same line when usage.json cannot be written", async () => {
    const home = await tempHome("status-line");
    await mkdir(path.join(home, "usage.json"));
    assert.equal(render(home, withLimits), "pilot Opus $1.23");
  });
});
