import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";

import { loadShowParked, projectColour, supertasksOf } from "./board-view.js";
import { boardServer, BOARD_PAGE, pageVersion, type BoardServerPorts } from "./board-server.ts";
import type { BoardSnapshot } from "./board.ts";
import { issueNumber, repoSlug } from "./ports/index.ts";
import { epochMilliseconds } from "./ports/epoch-milliseconds.ts";
import { epochSeconds } from "./ports/epoch-seconds.ts";
import { usedPercentage } from "./ports/used-percentage.ts";
import { FakeClock, FakeIssueTracker, FakeRepoHost, FakeStore } from "./testing/index.ts";

const PILOT = repoSlug("nadav-alon/pilot");

async function serving(t: TestContext, ports?: Partial<BoardServerPorts>) {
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
    usage: () => ({}),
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
    const guarded = page.match(/if \(ticket\.url\.startsWith\("https:\/\/"\)\) node\.href = ticket\.url;/g);
    assert.equal(guarded?.length, 1);
    assert.equal(page.match(/linkNode\("card"/g)?.length, 2);
  });

  it("serves a done-truncated project, not a truncated one, from /api/board when its recently closed read was cut off", async (t) => {
    const { base, tracker } = await serving(t);
    tracker.truncateClosedIssues(PILOT);
    const snapshot = (await (await fetch(`${base}/api/board`)).json()) as BoardSnapshot;
    const project = snapshot.projects.find((entry) => entry.repo === PILOT);
    assert.ok(project && "truncated" in project);
    assert.equal(project.doneTruncated, true);
    assert.equal(project.truncated, false);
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
    assert.match(page, /getElementById\("filters"\)\.hidden = name === "queue"/);
    assert.match(page, /getElementById\("chip"\)\.hidden = name !== "board"/);
    assert.match(page, /getElementById\("columns"\)\.hidden = name !== "board"/);
  });

  it("renders a kind badge on a review card and none on an implementation card", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
    const source = script.slice(script.indexOf("function element("), script.indexOf("function renderProjects(")) +
      script.slice(script.indexOf("function isHeld("), script.indexOf("function renderQueue("));
    type FakeNode = {
      textContent?: string;
      className?: string;
      children: FakeNode[];
      properties: Record<string, string>;
      dataset: Record<string, string>;
      style: { setProperty(name: string, value: string): void };
      append(...n: FakeNode[]): void;
    };
    const document = {
      createElement: (): FakeNode => {
        const properties: Record<string, string> = {};
        const node: FakeNode = {
          children: [],
          properties,
          dataset: {},
          style: { setProperty: (name, value) => void (properties[name] = value) },
          append: (...n) => void node.children.push(...n),
        };
        return node;
      },
    };
    const { cardNode, queueTicketNode } = new Function("document", "projectColour", `${source}; return { cardNode, queueTicketNode };`)(document, projectColour) as {
      cardNode(card: object): FakeNode;
      queueTicketNode(ticket: object): FakeNode;
    };
    const card = { url: "https://example.test/1", title: "T", repo: "o/r", number: 1, machineTickets: [] };
    const badges = (kind: string) =>
      cardNode({ ...card, kind })
        .children.filter((child) => child.className?.startsWith("badge"))
        .map((child) => child.textContent);

    assert.deepEqual(badges("ux-review"), ["ux-review"]);
    assert.deepEqual(badges("implementation"), []);
    const labelled = (noTriageLabel: boolean) =>
      cardNode({ ...card, kind: "implementation", noTriageLabel })
        .children.filter((child) => child.className?.startsWith("badge"))
        .map((child) => child.textContent);
    assert.deepEqual(labelled(true), ["no triage label"]);
    assert.deepEqual(labelled(false), []);
    assert.equal(cardNode({ ...card, kind: "implementation" }).properties["--project"], projectColour(repoSlug("o/r")));
    assert.equal(queueTicketNode({ url: card.url, title: "T", repo: "o/r", number: 1, blockers: [] }).properties["--project"], projectColour(repoSlug("o/r")));
    assert.deepEqual(cardNode({ ...card, kind: "implementation", blocked: true, blockers: ["#2"], blockerKeys: ["o/r#2", "o/s#3"] }).dataset, {
      ticket: "o/r#1",
      blockers: "o/r#2 o/s#3",
    });
    assert.deepEqual(cardNode({ ...card, kind: "implementation" }).dataset, { ticket: "o/r#1" });
    assert.deepEqual(queueTicketNode({ url: card.url, title: "T", repo: "o/r", number: 1, blockers: ["o/r#2"] }).dataset, {
      ticket: "o/r#1",
      blockers: "o/r#2",
    });
  });

  it("moves nothing for a reader who asks for reduced motion", () => {
    const style = /<style>([\s\S]*?)<\/style>/.exec(BOARD_PAGE)?.[1] ?? "";
    assert.match(style, /@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ animation: none !important; transition: none !important; \}/);
    assert.match(BOARD_PAGE, /const calm = matchMedia\("\(prefers-reduced-motion: reduce\)"\);/);
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(BOARD_PAGE)?.[1] ?? "";
    const animates = script.match(/\.animate\(/g)?.length ?? 0;
    const guarded = script.match(/calm\.matches/g)?.length ?? 0;
    assert.ok(animates > 0 && guarded >= 5, `${animates} animations, ${guarded} reduced-motion checks`);
  });

  it("answers the page's version, the same on each read, and never caches it", async (t) => {
    const { base } = await serving(t);

    const first = await fetch(`${base}/api/version`);
    const second = (await (await fetch(`${base}/api/version`)).json()) as { version: string };

    assert.equal(first.headers.get("cache-control"), "no-store");
    const { version } = (await first.json()) as { version: string };
    assert.match(version, /^[0-9a-f]{16}$/);
    assert.equal(second.version, version);
  });

  it("answers the usage snapshot from /api/usage, empty when none is recorded, and never caches it", async (t) => {
    const observation = { usedPercentage: usedPercentage(42), resetsAt: epochSeconds(1_800_000_000), observedAt: epochMilliseconds(1_799_990_000_000) };
    const { base } = await serving(t, { usage: () => ({ fiveHour: observation }) });
    const response = await fetch(`${base}/api/usage`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { fiveHour: observation });
    const empty = await serving(t);
    assert.deepEqual(await (await fetch(`${empty.base}/api/usage`)).json(), {});
  });

  it("refuses /api/usage to a non-local Host", async (t) => {
    const { base } = await serving(t);
    const status = await new Promise<number | undefined>((resolve) => {
      const req = request(`${base}/api/usage`, { headers: { host: "evil.example" } }, (res) => resolve(res.statusCode));
      req.end();
    });
    assert.equal(status, 403);
  });

  it("serves a page whose header polls /api/usage every 60 s, skipping while hidden, and ticks the countdown between reads", () => {
    assert.match(BOARD_PAGE, /<span id="usage"/);
    assert.match(BOARD_PAGE, /async function fetchUsage\(\) \{\s*if \(document\.hidden\) return;[\s\S]*?fetch\("\/api\/usage"/);
    assert.match(BOARD_PAGE, /const USAGE_MS = 60000;/);
    assert.match(BOARD_PAGE, /setInterval\(fetchUsage, USAGE_MS\);/);
    assert.match(BOARD_PAGE, /setInterval\(renderUsage, TICK_MS\);/);
    assert.match(BOARD_PAGE, /--usage-warn:[\s\S]*?prefers-color-scheme: dark[\s\S]*?--usage-warn:/);
  });

  it("gives the page a new version when its logic changes", () => {
    assert.notEqual(pageVersion("export const a = 1;"), pageVersion("export const a = 2;"));
    assert.equal(pageVersion("same"), pageVersion("same"));
  });

  it("serves a page that reloads onto a new version, keeping its tab and the projects switched off", () => {
    assert.match(BOARD_PAGE, /fetch\("\/api\/version"/);
    assert.match(BOARD_PAGE, /else if \(now !== version\) \{[\s\S]*?sessionStorage\.setItem\(KEPT[\s\S]*?location\.reload\(\);/);
    assert.match(BOARD_PAGE, /if \(kept\.tab === "board" \|\| kept\.tab === "landed"\) selectTab\(kept\.tab\);/);
    assert.doesNotMatch(BOARD_PAGE, /setInterval\(load/);
  });

  it("serves a Landed tab beside Queue and Board, listing the announcements by day and saying so when there are none", () => {
    assert.match(BOARD_PAGE, /<button role="tab" id="tab-landed" aria-selected="false">Landed<\/button>/);
    assert.match(BOARD_PAGE, /<main id="landed" hidden><\/main>/);
    assert.match(BOARD_PAGE, /landedDays\(snapshot, \{ repos: enabled \}\)/);
    assert.match(BOARD_PAGE, /landedTail\(snapshot, enabled\)/);
    assert.match(BOARD_PAGE, /render\(\);\s*renderLanded\(\);\s*\}\);/);
    assert.match(BOARD_PAGE, /"win" \+ \(entry\.supertask \? " super" : ""\)/);
    assert.match(BOARD_PAGE, /Nothing has landed in the last 30 days\./);
    assert.match(BOARD_PAGE, /\.win\.super \{ font-size: 1\.2rem;/);
  });

  it("serves the page shell at /", async (t) => {
    const { base } = await serving(t);

    const response = await fetch(`${base}/`);

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(await response.text(), BOARD_PAGE);
  });

  it("follows the system colour scheme, every colour coming from a theme variable", () => {
    const style = /<style>([\s\S]*?)<\/style>/.exec(BOARD_PAGE)?.[1] ?? "";
    const dark = /@media \(prefers-color-scheme: dark\) \{[\s\S]*?\n {2}\}\n/.exec(style)?.[0] ?? "";
    const light = /:root \{[\s\S]*?\}/.exec(style)?.[0] ?? "";
    const rules = style.replace(dark, "").replace(light, "");

    assert.match(light, /color-scheme: light dark/);
    assert.notEqual(dark, "");
    assert.deepEqual(
      [...light.matchAll(/(--[\w-]+):/g)].map((m) => m[1]),
      [...dark.matchAll(/(--[\w-]+):/g)].map((m) => m[1]),
    );
    const declarations = [...rules.matchAll(/[{;]\s*([\w-]+)\s*:\s*([^;}]+)/g)].map((m) => ({ property: m[1] ?? "", value: m[2] ?? "" }));
    const colourWords = /\b(?:white|black|red|green|blue|gray|grey|silver|orange|yellow|purple|pink|brown|navy|teal|lime|aqua|maroon|olive|fuchsia|gold|crimson|tomato|coral|salmon)\b/i;
    for (const { property, value } of declarations) {
      assert.doesNotMatch(value, /#[0-9a-fA-F]{3,8}\b/, `${property}: ${value}`);
      assert.doesNotMatch(value, /\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color|color-mix)a?\(/i, `${property}: ${value}`);
      assert.doesNotMatch(value, colourWords, `${property}: ${value}`);
    }
    const defined = new Set([...light.matchAll(/(--[\w-]+):/g)].map((m) => m[1]));
    const used = [...rules.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]);
    assert.notEqual(used.length, 0);
    for (const name of used) assert.ok(name === "--project" || defined.has(name), `${name} is not a defined theme variable`);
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

  it("paints each filter toggle's swatch with its project's colour", async (t) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
    const source =
      script.slice(script.indexOf("function element("), script.indexOf("const badge =")) +
      script.slice(script.indexOf("function renderProjects("), script.indexOf("function render("));
    type FakeNode = {
      className?: string;
      children: unknown[];
      properties: Record<string, string>;
      style: { setProperty(name: string, value: string): void };
      append(...n: unknown[]): void;
      replaceChildren(): void;
      addEventListener(): void;
    };
    const made: FakeNode[] = [];
    const filters = { children: [] as unknown[], replaceChildren() {}, append: (...n: unknown[]) => void filters.children.push(...n) };
    const document = {
      getElementById: () => filters,
      createElement: (): FakeNode => {
        const properties: Record<string, string> = {};
        const node: FakeNode = {
          children: [],
          properties,
          style: { setProperty: (name, value) => void (properties[name] = value) },
          append: (...n) => void node.children.push(...n),
          replaceChildren() {},
          addEventListener() {},
        };
        made.push(node);
        return node;
      },
    };
    class Option {}
    const renderProjects = new Function(
      "document", "projectColour", "Option", "repos", "enabled", "snapshot", "supertasksOf", "supertaskProgress", "render",
      `let supertask; ${source}; return renderProjects;`,
    )(document, projectColour, Option, new Set(["o/r"]), new Set(), { projects: [] }, () => [], () => "", () => {}) as () => void;

    renderProjects();

    const swatch = made.find((node) => node.className === "swatch");
    assert.equal(swatch?.properties["--project"], projectColour(repoSlug("o/r")));
  });
});

describe("boardServer's supertask sidebar", () => {
  type Node = {
    tag: string;
    textContent?: string;
    className?: string;
    style: { width?: string; setProperty(name?: string, value?: string): void };
    dataset: Record<string, string>;
    children: Node[];
    listeners: Record<string, (event: object) => void>;
    append(...n: Node[]): void;
    replaceChildren(...n: Node[]): void;
    addEventListener(type: string, listener: (event: object) => void): void;
  };
  const mount = async (t: TestContext) => {
    const { base } = await serving(t);
    const page = await (await fetch(`${base}/`)).text();
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
    const source = script.slice(script.indexOf("const repos"), script.indexOf("function render() {"));
    const byId = new Map<string, Node>();
    const make = (tag: string): Node => {
      const node: Node = {
        tag,
        style: { setProperty() {} },
        dataset: {},
        children: [],
        listeners: {},
        append: (...n) => void node.children.push(...n),
        replaceChildren: (...n) => void (node.children = n),
        addEventListener: (type, listener) => void (node.listeners[type] = listener),
      };
      return node;
    };
    const document = {
      createElement: make,
      getElementById: (id: string) => byId.get(id) ?? (byId.set(id, make("div")), byId.get(id) as Node),
    };
    const body = `${source}
      function render() { renderSupertasks(); renders++; }
      let renders = 0;
      return {
        cardNode,
        setSnapshot(value, on) { snapshot = value; enabled.clear(); on.forEach((repo) => enabled.add(repo)); },
        enable(repo) { enabled.add(repo); }, disable(repo) { enabled.delete(repo); },
        current: () => supertask,
        renderSupertasks,
      };`;
    const mounted = new Function("document", "supertasksOf", "projectColour", "loadShowParked", "saveShowParked", "localStorage", body)(document, supertasksOf, projectColour, loadShowParked, () => {}, { getItem: () => null }) as {
      cardNode(card: object): Node;
      setSnapshot(snapshot: object, on: string[]): void;
      disable(repo: string): void;
      current(): { repo: string; number: number } | undefined;
      renderSupertasks(): void;
    };
    return { ...mounted, byId: (id: string) => document.getElementById(id) };
  };
  const issueRow = (number: number, extra: object = {}) => ({
    number, title: `T${number}`, url: "https://example.test/", state: "open", labels: [], kind: "implementation", supertask: false, openBlockers: [], ...extra,
  });
  const snapshot = {
    projects: [
      { repo: "o/a", issues: [issueRow(3, { supertask: true, subIssueCounts: { closed: 1, total: 4 } }), issueRow(4, { supertask: true, subIssueCounts: { closed: 0, total: 0 } }), issueRow(5, { parent: { number: 3, closed: 1, total: 4 } })] },
      { repo: "o/b", issues: [issueRow(7, { supertask: true })] },
    ],
  };

  it("lists a tile per open supertask with its progress, 'no sub-issues' when it has none", async (t) => {
    const view = await mount(t);
    view.setSnapshot(snapshot, ["o/a", "o/b"]);
    view.renderSupertasks();

    const [heading, ...tiles] = view.byId("supertasks").children;
    assert.equal(heading?.textContent, "Supertasks (3)");
    assert.equal(tiles.length, 3);
    assert.equal(tiles[0]?.children[1]?.textContent, "o/a#3");
    assert.equal(tiles[0]?.children[2]?.children[0]?.style.width, "25%");
    assert.equal(tiles[0]?.children[3]?.textContent, "1/4 closed");
    assert.equal(tiles[1]?.children[3]?.textContent, "no sub-issues");
  });

  it("filters on a tile click, highlights it and shows a chip, and clears on a second click or the chip", async (t) => {
    const view = await mount(t);
    view.setSnapshot(snapshot, ["o/a", "o/b"]);
    view.renderSupertasks();
    const tile = () => view.byId("supertasks").children[1] as Node;

    tile().listeners.click?.({});
    assert.deepEqual(view.current(), { repo: "o/a", number: 3 });
    assert.match(tile().className ?? "", /selected/);
    const chip = view.byId("chip").children[0];
    assert.equal(chip?.textContent, "children of #3 ×");

    chip?.listeners.click?.({});
    assert.equal(view.current(), undefined);
    assert.equal(view.byId("chip").children.length, 0);

    tile().listeners.click?.({});
    tile().listeners.click?.({});
    assert.equal(view.current(), undefined);
  });

  it("applies the supertask's filter from a card's parent chip, without following the card's link", async (t) => {
    const view = await mount(t);
    view.setSnapshot(snapshot, ["o/a", "o/b"]);
    const card = { url: "https://example.test/5", title: "T", repo: "o/a", number: 5, kind: "implementation", machineTickets: [], parent: { number: 3, title: "Epic" } };
    const chip = view.cardNode(card).children.find((child) => child.textContent?.startsWith("↑"));
    const calls: string[] = [];

    chip?.listeners.click?.({ preventDefault: () => calls.push("prevent"), stopPropagation: () => calls.push("stop") });

    assert.deepEqual(view.current(), { repo: "o/a", number: 3 });
    assert.deepEqual(calls, ["prevent", "stop"]);
  });

  it("keeps the filter when a parent chip is clicked on a card whose supertask is already selected", async (t) => {
    const view = await mount(t);
    view.setSnapshot(snapshot, ["o/a", "o/b"]);
    const card = { url: "https://example.test/5", title: "T", repo: "o/a", number: 5, kind: "implementation", machineTickets: [], parent: { number: 3, title: "Epic" } };
    const chip = view.cardNode(card).children.find((child) => child.textContent?.startsWith("↑"));

    chip?.listeners.click?.({ preventDefault: () => {}, stopPropagation: () => {} });
    chip?.listeners.click?.({ preventDefault: () => {}, stopPropagation: () => {} });

    assert.deepEqual(view.current(), { repo: "o/a", number: 3 });
  });

  it("leaves a parent chip to follow the card's link when the parent is not an open supertask", async (t) => {
    const view = await mount(t);
    view.setSnapshot(snapshot, ["o/a", "o/b"]);
    const card = { url: "https://example.test/5", title: "T", repo: "o/a", number: 5, kind: "implementation", machineTickets: [], parent: { number: 99, title: "Closed epic" } };
    const chip = view.cardNode(card).children.find((child) => child.textContent?.startsWith("↑"));
    const calls: string[] = [];

    chip?.listeners.click?.({ preventDefault: () => calls.push("prevent"), stopPropagation: () => calls.push("stop") });

    assert.equal(view.current(), undefined);
    assert.deepEqual(calls, []);
  });

  it("hides a project's tiles when it is turned off, and clears the filter if it was one of them", async (t) => {
    const view = await mount(t);
    view.setSnapshot(snapshot, ["o/a", "o/b"]);
    view.renderSupertasks();
    view.byId("supertasks").children[3]?.listeners.click?.({});
    assert.deepEqual(view.current(), { repo: "o/b", number: 7 });

    view.disable("o/b");
    view.renderSupertasks();

    assert.equal(view.current(), undefined);
    assert.equal(view.byId("supertasks").children[0]?.textContent, "Supertasks (2)");
    assert.equal(view.byId("chip").children.length, 0);
  });

  it("has no supertask <select>", async (t) => {
    const { base } = await serving(t);
    assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /element\("select"\)|All supertasks/);
  });
});
