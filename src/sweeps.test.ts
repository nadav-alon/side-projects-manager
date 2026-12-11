import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SweepReport } from "./summary.ts";
import {
  SWEEPS,
  runSweeps,
  startLoopTurnSweeps,
  type LoopTurnSweepReport,
  type Sweep,
  type SweepContext,
} from "./sweeps.ts";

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
    const into: SweepReport[] = [];
    await runSweeps(
      [sweep("a", { aside: "a" }), sweep("b", {}), sweep("c", { waiting: ["c"] })],
      context,
      into,
    );
    assert.deepEqual(ran, ["a", "b", "c"]);
    assert.deepEqual(into, [{ aside: "a" }, {}, { waiting: ["c"] }]);
  });

  it("keeps the reports of the sweeps before one that throws", async () => {
    const into: SweepReport[] = [];
    await assert.rejects(
      runSweeps(
        [
          { name: "ok", runs: "once per invocation", run: async () => ({ section: "ok" }) },
          { name: "bad", runs: "once per invocation", run: async () => Promise.reject(new Error("boom")) },
        ],
        context,
        into,
      ),
      /boom/,
    );
    assert.deepEqual(into, [{ section: "ok" }]);
  });
});

describe("runSweeps and selection-scan sweeps", () => {
  it("leaves a sweep that runs at each selection scan to the scan", async () => {
    const into: SweepReport[] = [];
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
    assert.deepEqual(into, []);
  });
});

describe("startLoopTurnSweeps", () => {
  it("starts the loop-turn sweeps once and runs them in list order at every turn", async () => {
    const log: string[] = [];
    const turn = (name: string): Sweep => ({
      name,
      runs: "each loop turn",
      start: () => {
        log.push(`start ${name}`);
        return async () => {
          log.push(`run ${name}`);
        };
      },
    });
    const once: Sweep = {
      name: "once",
      runs: "once per invocation",
      run: async () => Promise.reject(new Error("must not run")),
    };
    const next = startLoopTurnSweeps([turn("a"), once, turn("b")], context, {});
    await next();
    await next();
    assert.deepEqual(log, ["start a", "start b", "run a", "run b", "run a", "run b"]);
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
        "once per invocation",
        "each loop turn",
        "each loop turn",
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
        "announcement sweep",
        "pending ready sweep",
        "pending merge sweep",
        "conflict sweep",
        "spec review sweep",
      ],
    );
  });
});


describe("SWEEPS loop-turn entries", () => {
  it("seed the report's settled arrays, the ready and merge entries sharing one settledMerges", () => {
    const state = {
      pendingReadies: () => [],
      pendingMerges: () => [],
      settleReady: () => {},
      settleMerge: () => {},
    };
    const into: LoopTurnSweepReport = {};
    startLoopTurnSweeps(SWEEPS, { ports: {}, state } as unknown as SweepContext, into);
    assert.deepEqual(into.settledReadies, []);
    assert.deepEqual(into.settledMerges, []);
    const merges = into.settledMerges;
    startLoopTurnSweeps(SWEEPS, { ports: {}, state } as unknown as SweepContext, into);
    assert.equal(into.settledMerges, merges);
  });
});
