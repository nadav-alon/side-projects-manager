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

describe("parseFindings boundaries and shapes", () => {
  it("ends the last finding at a trailing heading of its level or higher, or a rule", () => {
    const report = "### Finding 1: A\n- Screen: /\n#### Detail\nmore\n## Summary\nAll fine.";
    assert.deepEqual(parseFindings(report), [
      { title: "A", body: "- Screen: /\n#### Detail\nmore", belongsIn: "project" },
    ]);
    assert.equal(parseFindings("### Finding 1: A\nbody\n---\nclosing prose")?.[0]?.body, "body");
    assert.equal(parseFindings("### Finding 1: A\nbody\n### Notes\nx")?.[0]?.body, "body");
  });

  it("reads a heading with no separator", () => {
    assert.deepEqual(
      parseFindings("### Finding 1\nx\n### Finding 2 Title\ny")?.map((finding) => finding.title),
      ["Finding 1", "Title"],
    );
  });

  it("reads nothing when a finding is announced in a shape it cannot read", () => {
    assert.equal(parseFindings("### Finding 1: A\nx\n**Finding 2: B**\ny"), undefined);
  });

  it("tags household-ui from a Repo line however it is written", () => {
    for (const line of ["- Repo: `household-ui`.", "Repo: household-ui (shared token)", "Repo: nadav-alon/household-ui", "Repo: Household-UI"]) {
      assert.equal(parseFindings(`### Finding 1: A\n${line}`)?.[0]?.belongsIn, "household-ui", line);
    }
  });
});
