import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";

import { projectColour } from "./board-view.js";
import { boardServer, BOARD_PAGE } from "./board-server.ts";
import type { BoardPorts, BoardSnapshot } from "./board.ts";
import { issueNumber, repoSlug } from "./ports/index.ts";
import { FakeClock, FakeIssueTracker, FakeRepoHost, FakeStore } from "./testing/index.ts";

const PILOT = repoSlug("nadav-alon/pilot");

async function serving(t: TestContext, ports?: Partial<BoardPorts>) {
  const store = new FakeStore();
  store.register(PILOT);
  const tracker = new FakeIssueTracker();
  tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Work" });
  const clock = new FakeClock();
  const server = boardServer({
    store,
    tracker,
    repoHost: new FakeRepoHost(),
    halt: { engaged: async () => false },
    now: () => clock.now(),
    ...ports,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { tracker, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("boardServer", () => {
  it("serves an inline script that parses", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1];
    assert.ok(script, "page has an inline module script");
    const body = script.replace(/^import[\s\S]*?from .*$/gm, "");
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    assert.doesNotThrow(() => new AsyncFunction(body));
  });

  it("serves an inline script that links only https URLs, on board cards and queue tickets", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    const guarded = page.match(/if \((?:card|ticket)\.url\.startsWith\("https:\/\/"\)\) node\.href = (?:card|ticket)\.url;/g);
    assert.equal(guarded?.length, 2);
  });

  it("serves a truncated project from /api/board when its recently closed read was cut off", async (t) => {
    const { base, tracker } = await serving(t);
    tracker.truncateClosedIssues(PILOT);
    const snapshot = (await (await fetch(`${base}/api/board`)).json()) as BoardSnapshot;
    const project = snapshot.projects.find((entry) => entry.repo === PILOT);
    assert.ok(project && "truncated" in project);
    assert.equal(project.truncated, true);
  });

  it("renders the loop's halt notice above the queue sections", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /queueNotice\(snapshot\)/);
    assert.match(page, /element\("p", notice, "notice"\)/);
  });

  it("serves a halted snapshot from /api/board when the halt is engaged", async (t) => {
    const { base } = await serving(t, { halt: { engaged: async () => true } });
    const snapshot = (await (await fetch(`${base}/api/board`)).json()) as BoardSnapshot;
    assert.equal(snapshot.halted, true);
  });

  it("serves a queue that folds each project's held tickets under a closed 'N held' details", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /element\("details"\)/);
    assert.match(page, /element\("summary", held\.length \+ " held"\)/);
    assert.doesNotMatch(page, /fold\.open|setAttribute\("open"/);
  });

  it("keeps the hidden attribute stronger than the page's display rules, so a tab's panels vanish with it", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
    assert.match(page, /getElementById\("queue"\)\.hidden = name !== "queue"/);
    assert.match(page, /getElementById\("filters"\)\.hidden = name !== "board"/);
    assert.match(page, /getElementById\("columns"\)\.hidden = name !== "board"/);
  });

  it("renders a kind badge on a review card and none on an implementation card", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
    const source = script.slice(script.indexOf("function element("), script.indexOf("function renderFilters("));
    type FakeNode = {
      textContent?: string;
      className?: string;
      children: FakeNode[];
      properties: Record<string, string>;
      style: { setProperty(name: string, value: string): void };
      append(...n: FakeNode[]): void;
    };
    const document = {
      createElement: (): FakeNode => {
        const properties: Record<string, string> = {};
        const node: FakeNode = {
          children: [],
          properties,
          style: { setProperty: (name, value) => void (properties[name] = value) },
          append: (...n) => void node.children.push(...n),
        };
        return node;
      },
    };
    const cardNode = new Function("document", "projectColour", `${source}; return cardNode;`)(document, projectColour) as (card: object) => FakeNode;
    const card = { url: "https://example.test/1", title: "T", repo: "o/r", number: 1, machineTickets: [] };
    const badges = (kind: string) =>
      cardNode({ ...card, kind })
        .children.filter((child) => child.className?.startsWith("badge"))
        .map((child) => child.textContent);

    assert.deepEqual(badges("ux-review"), ["ux-review"]);
    assert.deepEqual(badges("implementation"), []);
    assert.equal(cardNode({ ...card, kind: "implementation" }).properties["--project"], projectColour(repoSlug("o/r")));
  });

  it("serves the page shell at /", async (t) => {
    const { base } = await serving(t);

    const response = await fetch(`${base}/`);

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(await response.text(), BOARD_PAGE);
  });

  it("serves the board's JSON, assembled afresh on each request", async (t) => {
    const { base, tracker } = await serving(t);

    const first = (await (await fetch(`${base}/api/board`)).json()) as BoardSnapshot;
    tracker.addEligibleTicket(PILOT, { number: issueNumber(2), title: "Later" });
    const second = (await (await fetch(`${base}/api/board`)).json()) as BoardSnapshot;

    const count = (snapshot: BoardSnapshot) =>
      snapshot.projects.flatMap((project) => ("issues" in project ? project.issues : [])).length;
    assert.equal(count(first), 1);
    assert.equal(count(second), 2);
  });

  it("answers 500 with the reason when the registry cannot be read", async (t) => {
    const { base } = await serving(t, {
      store: { loadRegistry: async () => { throw new Error("registry unreadable"); }, loadState: async () => ({ projects: new Map() }) },
    });

    const response = await fetch(`${base}/api/board`);

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "registry unreadable" });
  });

  it("refuses anything but GET, any other path, and a foreign Host", async (t) => {
    const { base } = await serving(t);

    assert.equal((await fetch(`${base}/api/board`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const { port } = new URL(base);
    const foreign = await new Promise<number | undefined>((resolve, reject) => {
      request(
        { host: "127.0.0.1", port, path: "/api/board", headers: { host: "evil.example" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      )
        .on("error", reject)
        .end();
    });
    assert.equal(foreign, 403);
  });
});

describe("boardServer's page logic", () => {
  it("serves the Board tab's logic as JavaScript at /board-view.js, which the page loads", async (t) => {
    const { base } = await serving(t);

    const response = await fetch(`${base}/board-view.js`);

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/javascript/);
    assert.match(await response.text(), /export function boardCards/);
    assert.match(BOARD_PAGE, /from "\/board-view\.js"/);
  });

  it("paints each card, queue ticket and filter toggle with its project's colour", () => {
    assert.match(BOARD_PAGE, /projectColour\(card\.repo\)/);
    assert.match(BOARD_PAGE, /projectColour\(ticket\.repo\)/);
    assert.match(BOARD_PAGE, /projectColour\(repo\)/);
  });
});
