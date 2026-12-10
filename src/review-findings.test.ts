import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseFindings } from "./review-findings.ts";

describe("parseFindings", () => {
  it("reads each finding's title and body, in order", () => {
    const report = [
      "Intro line.",
      "### Finding 1: Button too small",
      "- Screen: /home",
      "- Repro: 412×915, light",
      "### Finding 2 — Copy unclear",
      "- Screen: /settings",
    ].join("\n");
    assert.deepEqual(parseFindings(report), [
      { title: "Button too small", body: "- Screen: /home\n- Repro: 412×915, light", belongsIn: "project" },
      { title: "Copy unclear", body: "- Screen: /settings", belongsIn: "project" },
    ]);
  });

  it("tags a finding household-ui when its Repo line says so", () => {
    const report = "### Finding 1: Token off\n- Screen: /\n- Repo: `household-ui`\n### Finding 2: Other\n- Repo: this project";
    assert.deepEqual(
      parseFindings(report)?.map((finding) => finding.belongsIn),
      ["household-ui", "project"],
    );
  });

  it("reads nothing from a report without findings", () => {
    assert.equal(parseFindings(""), undefined);
    assert.equal(parseFindings("Looks fine to me."), undefined);
  });
});
