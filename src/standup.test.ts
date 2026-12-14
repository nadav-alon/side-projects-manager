import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { documentStore } from "./adapters/document-store.ts";
import { appName, commitSha, issueNumber, repoSlug, type RegisteredProject } from "./ports/index.ts";
import { gatherStandup, renderStandup } from "./standup.ts";
import { FakeIssueTracker } from "./testing/fake-issue-tracker.ts";
import { FakeRepoHost } from "./testing/fake-repo-host.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const ATLAS = repoSlug("nadav-alon/atlas");
const HOUSEHOLD = repoSlug("nadav-alon/household");
const FIRST = commitSha("1111111111111111111111111111111111111111");
const SECOND = commitSha("2222222222222222222222222222222222222222");
const NOW = new Date("2026-12-11T12:00:00Z");

function project(repo: typeof PILOT, rest: Partial<RegisteredProject> = {}): RegisteredProject {
  return { repo, paused: false, turbo: false, ...rest };
}

describe("gatherStandup", () => {
  it("reports each project's waiting list, and UI changes per kind for a UI project only", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Ready" });
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });

    const standup = await gatherStandup({ tracker, repoHost }, [project(PILOT, { ui: true }), project(ATLAS)], NOW);

    const [pilot, atlas] = standup;
    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.equal(pilot.waiting.issuesByLabel["ready-for-agent"].length, 1);
    assert.deepEqual(Object.keys(pilot.uiChanges ?? {}), ["ux-review", "design-review"]);
    assert.deepEqual(pilot.uiChanges?.["ux-review"], {
      outcome: "changes",
      base: FIRST,
      files: [{ path: "a.tsx" }],
      tooBig: false,
    });
    assert.ok(atlas !== undefined && "waiting" in atlas);
    assert.equal(atlas.uiChanges, undefined);
  });

  it("carries each ticket's author, and marks a ticket another account opened as not the developer's", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(1), title: "Mine" });
    tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(2), title: "Theirs" }, { author: "someone-else" });

    const [pilot] = await gatherStandup({ tracker, repoHost }, [project(PILOT)], NOW);

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.deepEqual(
      pilot.waiting.issuesByLabel["needs-triage"].map(({ number, author, byDeveloper }) => ({ number, author, byDeveloper })),
      [
        { number: 1, author: "nadav-alon", byDeveloper: true },
        { number: 2, author: "someone-else", byDeveloper: false },
      ],
    );
    assert.match(renderStandup([pilot]), /"author":"someone-else","byDeveloper":false/);
  });

  it("prints a design-review sharing the UX kind's base as same-as", async () => {
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });

    const [pilot] = await gatherStandup({ tracker: new FakeIssueTracker(), repoHost }, [project(PILOT, { ui: true })], NOW);

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.equal(pilot.uiChanges?.["ux-review"].outcome, "changes");
    assert.deepEqual(pilot.uiChanges?.["design-review"], { outcome: "same-as", kind: "ux-review" });
  });

  it("prints both kinds as gathered when a kind has an open review", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });
    tracker.addDesignReviewTicket(PILOT, { number: issueNumber(2), title: "Design review" });

    const [pilot] = await gatherStandup({ tracker, repoHost }, [project(PILOT, { ui: true })], NOW);

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.equal(pilot.uiChanges?.["ux-review"].outcome, "changes");
    assert.equal(pilot.uiChanges?.["design-review"].outcome, "open-review");
  });

  it("prints both kinds as gathered when their bases differ", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.addDefaultBranchCommit(PILOT, new Date("2026-10-01T00:00:00Z"), SECOND);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });
    repoHost.setComparison(PILOT, SECOND, { files: [{ path: "b.tsx", patch: "y" }], cutOff: false });
    const uxReview = tracker.addUxReviewTicket(PILOT, { number: issueNumber(2), title: "UX review" });
    tracker.closeOutOfBand(uxReview, new Date("2026-10-02T00:00:00Z"));

    const [pilot] = await gatherStandup({ tracker, repoHost }, [project(PILOT, { ui: true })], NOW);

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.deepEqual(pilot.uiChanges?.["ux-review"], {
      outcome: "changes",
      base: SECOND,
      files: [{ path: "b.tsx" }],
      tooBig: false,
    });
    assert.deepEqual(pilot.uiChanges?.["design-review"], {
      outcome: "changes",
      base: FIRST,
      files: [{ path: "a.tsx" }],
      tooBig: false,
    });
  });

  it("prints both kinds as gathered when the design-review kind has a recent review", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });
    const design = tracker.addDesignReviewTicket(PILOT, { number: issueNumber(2), title: "Design review" });
    tracker.createdOutOfBand(design, new Date("2026-12-10T00:00:00Z"));
    tracker.closeOutOfBand(design, new Date("2026-12-10T06:00:00Z"));

    const [pilot] = await gatherStandup({ tracker, repoHost }, [project(PILOT, { ui: true })], NOW);

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.equal(pilot.uiChanges?.["ux-review"].outcome, "changes");
    assert.equal(pilot.uiChanges?.["design-review"].outcome, "recent-review");
  });

  it("prints both kinds as gathered when the UX kind has a recent review", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });
    const ux = tracker.addUxReviewTicket(PILOT, { number: issueNumber(2), title: "UX review" });
    tracker.createdOutOfBand(ux, new Date("2026-12-10T00:00:00Z"));
    tracker.closeOutOfBand(ux, new Date("2026-12-10T06:00:00Z"));

    const [pilot] = await gatherStandup({ tracker, repoHost }, [project(PILOT, { ui: true })], NOW);

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.equal(pilot.uiChanges?.["ux-review"].outcome, "recent-review");
    assert.equal(pilot.uiChanges?.["design-review"].outcome, "changes");
  });

  it("renders the standup as exactly its compact JSON, unindented", () => {
    const input = [
      {
        repo: PILOT,
        waiting: {
          issuesByLabel: { "ready-for-agent": [{ number: issueNumber(1), title: "two  spaces\nand a newline" }] },
        },
        uiChanges: {
          "ux-review": { outcome: "changes", base: FIRST, files: [{ path: "a.tsx" }], tooBig: false },
          "design-review": { outcome: "same-as", kind: "ux-review" },
        },
      },
      { repo: ATLAS, error: "x  y" },
    ] as unknown as Parameters<typeof renderStandup>[0];

    assert.equal(renderStandup(input), JSON.stringify(input));
  });

  it("skips a paused project", async () => {
    const standup = await gatherStandup(
      { tracker: new FakeIssueTracker(), repoHost: new FakeRepoHost() },
      [project(PILOT, { paused: true }), project(ATLAS)],
      NOW,
    );

    assert.deepEqual(standup.map(({ repo }) => repo), [ATLAS]);
  });

  it("reports a project whose read fails with its error, and still reports the rest", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const listOpen = repoHost.listOpenPullRequests.bind(repoHost);
    repoHost.listOpenPullRequests = async (repo) => {
      if (repo === PILOT) {
        throw new Error("rate limited");
      }
      return listOpen(repo);
    };

    const standup = await gatherStandup({ tracker, repoHost }, [project(PILOT), project(ATLAS)], NOW);

    assert.deepEqual(standup[0], { repo: PILOT, error: "rate limited" });
    assert.ok(standup[1] !== undefined && "waiting" in standup[1]);
  });

  it("reports a UI project whose UI changes fail with its error alone, dropping its waiting list", async () => {
    const repoHost = new FakeRepoHost();
    repoHost.readFirstCommit = async () => {
      throw new Error("no commits");
    };

    const standup = await gatherStandup({ tracker: new FakeIssueTracker(), repoHost }, [
      project(PILOT, { ui: true }),
    ], NOW);

    assert.deepEqual(standup, [{ repo: PILOT, error: "no commits" }]);
  });
});

describe("gatherStandup for a monorepo", () => {
  it("gathers each app's series on its own, per kind", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const open = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Catalogue" });
    tracker.forAppOutOfBand(open, appName("catalogue"));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [
        { path: "apps/catalogue/a.tsx", patch: "x" },
        { path: "apps/recipes/b.tsx", patch: "x" },
      ],
      cutOff: false,
    });

    const [pilot] = await gatherStandup(
      { tracker, repoHost },
      [project(PILOT, { ui: true, apps: [appName("catalogue"), appName("recipes")] })],
      NOW,
    );

    assert.ok(pilot !== undefined && "waiting" in pilot);
    assert.equal(pilot.uiChanges, undefined);
    assert.deepEqual(Object.keys(pilot.uiChangesByApp ?? {}), ["catalogue", "recipes"]);
    assert.equal(pilot.uiChangesByApp?.["catalogue"]?.["ux-review"].outcome, "open-review");
    assert.deepEqual(pilot.uiChangesByApp?.["recipes"]?.["ux-review"], {
      outcome: "changes",
      base: FIRST,
      files: [{ path: "apps/recipes/b.tsx" }],
      tooBig: false,
    });
    assert.deepEqual(pilot.uiChangesByApp?.["recipes"]?.["design-review"], { outcome: "same-as", kind: "ux-review" });
  });
});

describe("the registered household", () => {
  it("is a UI project with one review series per app, so standup gathers each app's UI changes", async () => {
    const projects = await documentStore(path.join(import.meta.dirname, "..")).loadRegistry();
    const household = projects.find((p) => p.repo === HOUSEHOLD);
    assert.ok(household !== undefined);
    assert.equal(household.ui, true);
    assert.deepEqual(household.apps, [appName("catalogue"), appName("nutrition"), appName("recipes")]);

    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(household.repo, FIRST);
    repoHost.setComparison(household.repo, FIRST, { files: [{ path: "apps/recipes/a.tsx", patch: "x" }], cutOff: false });
    const [entry] = await gatherStandup({ tracker: new FakeIssueTracker(), repoHost }, [household], NOW);

    assert.ok(entry !== undefined && "waiting" in entry);
    assert.equal(entry.uiChanges, undefined);
    assert.deepEqual(entry.uiChangesByApp?.["recipes"]?.["ux-review"], {
      outcome: "changes",
      base: FIRST,
      files: [{ path: "apps/recipes/a.tsx" }],
      tooBig: false,
    });
    assert.deepEqual(entry.uiChangesByApp?.["catalogue"]?.["ux-review"], {
      outcome: "changes",
      base: FIRST,
      files: [],
      tooBig: false,
    });
  });
});
