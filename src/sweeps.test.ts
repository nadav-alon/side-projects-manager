import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SWEEPS, runSweeps, type Sweep, type SweepContext, type SweepReport } from "./sweeps.ts";

const context = {} as SweepContext;

describe("runSweeps", () => {
  it("runs the sweeps in list order and merges their reports", async () => {
    const ran: string[] = [];
    const sweep = (name: string, report: SweepReport): Sweep => ({
      name,
      runs: "once per invocation",
      run: async () => {
        ran.push(name);
        return report;
      },
    });
    const into: SweepReport = {};
    await runSweeps(
      [sweep("a", { uniformSyncSweeps: [] }), sweep("b", {}), sweep("c", { failingWorkflows: [] })],
      context,
      into,
    );
    assert.deepEqual(ran, ["a", "b", "c"]);
    assert.deepEqual(into, { uniformSyncSweeps: [], failingWorkflows: [] });
  });

  it("keeps the reports of the sweeps before one that throws", async () => {
    const into: SweepReport = {};
    await assert.rejects(
      runSweeps(
        [
          { name: "ok", runs: "once per invocation", run: async () => ({ packageBumpSweeps: [] }) },
          { name: "bad", runs: "once per invocation", run: async () => Promise.reject(new Error("boom")) },
        ],
        context,
        into,
      ),
      /boom/,
    );
    assert.deepEqual(into, { packageBumpSweeps: [] });
  });
});

describe("runSweeps and selection-scan sweeps", () => {
  it("leaves a sweep that runs at each selection scan to the scan", async () => {
    const into: SweepReport = {};
    await runSweeps(
      [
        {
          name: "scan",
          runs: "each selection scan",
          run: async () => Promise.reject(new Error("must not run")),
        },
      ],
      context,
      into,
    );
    assert.deepEqual(into, {});
  });
});

describe("SWEEPS", () => {
  it("declares when each sweep runs", () => {
    assert.deepEqual(
      SWEEPS.map((sweep) => sweep.runs),
      [
        "once per invocation",
        "once per invocation",
        "once per invocation",
        "once per invocation",
        "once per invocation",
        "once per invocation",
        "each selection scan",
        "each selection scan",
      ],
    );
  });

  it("lists the sweeps in their running order", () => {
    assert.deepEqual(
      SWEEPS.map((sweep) => sweep.name),
      [
        "uniform sync sweep",
        "package bump sweep",
        "ux-script sweep",
        "failing workflows",
        "grant",
        "recorded discovery",
        "conflict sweep",
        "spec review sweep",
      ],
    );
  });
});

