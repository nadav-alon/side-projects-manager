import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SweepReport } from "./summary.ts";
import {
  SWEEPS,
  runSweeps,
  startLoopTurnSweeps,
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
          start: () => ({
            run: async () => Promise.reject(new Error("must not run")),
            report: () => ({}),
          }),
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
        return {
          turn: async () => {
            log.push(`run ${name}`);
          },
          report: () => ({}),
        };
      },
    });
    const once: Sweep = {
      name: "once",
      runs: "once per invocation",
      run: async () => Promise.reject(new Error("must not run")),
    };
    const { next } = startLoopTurnSweeps([turn("a"), once, turn("b")], context);
    await next();
    await next();
    assert.deepEqual(log, ["start a", "start b", "run a", "run b", "run a", "run b"]);
  });

  it("reports each loop-turn sweep's own report, in list order", () => {
    const sweep = (name: string): Sweep => ({
      name,
      runs: "each loop turn",
      start: () => ({ turn: async () => {}, report: () => ({ section: name }) }),
    });
    const { reports } = startLoopTurnSweeps([sweep("a"), sweep("b")], context);
    assert.deepEqual(reports(), [{ section: "a" }, { section: "b" }]);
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
        "once per invocation",
        "once per invocation",
        "each loop turn",
        "each loop turn",
        "each selection scan",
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
        "unscoped projects",
        "grant",
        "recorded discovery",
        "announcement sweep",
        "triage sweep",
        "pending ready sweep",
        "pending merge sweep",
        "foreign edit sweep",
        "conflict sweep",
        "spec review sweep",
      ],
    );
  });
});


describe("SWEEPS loop-turn entries", () => {
  it("report nothing while nothing has settled", () => {
    const state = {
      pendingReadies: () => [],
      pendingMerges: () => [],
      settleReady: () => {},
      settleMerge: () => {},
    };
    const { reports } = startLoopTurnSweeps(SWEEPS, { ports: {}, state } as unknown as SweepContext);
    assert.deepEqual(reports(), [{}, {}]);
  });
});
