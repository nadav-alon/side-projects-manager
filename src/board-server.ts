import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";

import { boardSnapshot, type BoardPorts } from "./board.ts";
import { errorMessage } from "./error-message.ts";

/**
 * The page shell `GET /` serves: a Queue tab (the default) and a Board tab drawn from `/api/board` by
 * `/board-view.js`. It holds no token of its own, since the server reads
 * through the manager's adapters. Text goes in by `textContent` alone, so an
 * issue title is never read as markup.
 */
export const BOARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Board</title>
<style>
  body { font: 14px system-ui, sans-serif; margin: 0; background: #f4f5f7; color: #1f2328; }
  header { display: flex; gap: 1rem; align-items: center; padding: .5rem 1rem; background: #fff; border-bottom: 1px solid #d0d7de; }
  nav button { border: 0; background: none; font: inherit; padding: .4rem .8rem; cursor: pointer; }
  nav button[aria-selected="true"] { border-bottom: 2px solid #0969da; font-weight: 600; }
  [hidden] { display: none !important; }
  #filters { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; padding: .5rem 1rem; }
  #filters label { display: inline-flex; gap: .25rem; align-items: center; background: #fff; border: 1px solid #d0d7de; border-radius: 1rem; padding: .1rem .6rem; }
  #columns { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: .75rem; align-items: start; }
  .column { background: #e9ecef; border-radius: 6px; padding: .5rem; }
  .column h2 { font-size: 1rem; margin: 0 0 .5rem; }
  .card { display: block; background: #fff; border: 1px solid #d0d7de; border-left: 5px solid var(--project, #d0d7de); border-radius: 6px; padding: .5rem; margin-bottom: .5rem; color: inherit; text-decoration: none; }
  .swatch { display: inline-block; width: .7rem; height: .7rem; border-radius: 50%; background: var(--project, #d0d7de); }
  .card.blocked, .card.greyed { opacity: .55; }
  .error { color: #b00; }
  #columns > .notice { grid-column: 1 / -1; margin: 0; }
  .notice { background: #fff8c5; border: 1px solid #d4a72c; border-radius: 6px; padding: .5rem .75rem; }
  #queue { padding: 0 1rem 1rem; }
  .ref { color: #57606a; font-size: .85em; }
  .badge { display: inline-block; font-size: .75em; border-radius: .6rem; padding: 0 .5rem; margin: .2rem .2rem 0 0; background: #ddf4ff; }
  .badge.warn { background: #ffebe9; }
  .badge.ok { background: #dafbe1; }
  .badge.chip { background: #fbefff; }
  #board { display: flex; gap: .75rem; align-items: start; padding: 0 1rem 1rem; }
  #columns { flex: 1; min-width: 0; padding: 0; }
  #supertasks { flex: 0 0 15rem; }
  #supertasks h2 { font-size: 1rem; margin: 0 0 .5rem; }
  .tile { display: block; width: 100%; text-align: left; font: inherit; background: #fff; border: 1px solid #d0d7de; border-radius: 6px; padding: .5rem; margin-bottom: .5rem; cursor: pointer; }
  .tile.selected { border-color: #0969da; box-shadow: 0 0 0 2px #b6e3ff; }
  .bar { height: .4rem; background: #d0d7de; border-radius: .2rem; margin: .3rem 0 .1rem; }
  .bar .fill { height: 100%; background: #1a7f37; border-radius: .2rem; }
</style>
</head>
<body>
<header>
  <nav role="tablist">
    <button role="tab" id="tab-queue" aria-selected="true">Queue</button>
    <button role="tab" id="tab-board" aria-selected="false">Board</button>
  </nav>
  <button id="refresh">Refresh</button>
  <span id="status"></span>
</header>
<main id="queue">Loading…</main>
<div id="filters" hidden><span id="projects"></span><span id="chip"></span></div>
<div id="board">
  <aside id="supertasks" hidden></aside>
  <main id="columns" hidden></main>
</div>
<script type="module">
import { COLUMNS, boardCards, filterCards, truncationNotices, queueNotice, projectColour, queueSections, readTime, supertaskProgress, supertasksOf } from "/board-view.js";

const repos = new Set();
let snapshot;
const enabled = new Set();
let supertask;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function paint(node, repo) {
  node.style.setProperty("--project", projectColour(repo));
}

function linkNode(className, ticket) {
  const node = element("a", undefined, className);
  if (ticket.url.startsWith("https://")) node.href = ticket.url;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  paint(node, ticket.repo);
  return node;
}

const badge = (text, className = "") => element("span", text, "badge " + className);

function pullRequestBadges(pullRequest) {
  if (pullRequest.error) return [badge("PR state unknown", "warn")];
  return [
    badge(pullRequest.draft ? "draft" : "ready"),
    badge("checks " + pullRequest.checks, pullRequest.checks === "red" ? "warn" : pullRequest.checks === "green" ? "ok" : ""),
    ...(pullRequest.needsRebase ? [badge("needs-rebase", "warn")] : []),
  ];
}

function cardNode(card) {
  const node = linkNode("card" + (card.blocked ? " blocked" : ""), card);
  node.append(element("div", card.title), element("div", card.repo + "#" + card.number, "ref"));
  if (card.kind !== "implementation") node.append(badge(card.kind));
  if (card.parent) {
    const chip = badge("↑ " + (card.parent.title ?? "#" + card.parent.number), "chip");
    chip.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setSupertask({ repo: card.repo, number: card.parent.number });
    });
    node.append(chip);
  }
  if (card.priority) node.append(badge("priority " + card.priority));
  if (card.size) node.append(badge("size " + card.size));
  if (card.model) node.append(badge("model " + card.model));
  if (card.turboable) node.append(badge("turboable"));
  if (card.needsGrilling) node.append(badge("needs-grilling"));
  for (const kind of card.machineTickets) node.append(badge(kind));
  if (card.pullRequest) node.append(...pullRequestBadges(card.pullRequest));
  if (card.blocked) node.append(badge("blocked by " + card.blockers.join(", "), "warn"));
  return node;
}

function renderFilters() {
  const filters = document.getElementById("projects");
  filters.replaceChildren();
  for (const repo of repos) {
    const label = element("label");
    const box = element("input");
    box.type = "checkbox";
    box.checked = enabled.has(repo);
    box.addEventListener("change", () => {
      box.checked ? enabled.add(repo) : enabled.delete(repo);
      render();
    });
    const swatch = element("span", undefined, "swatch");
    paint(swatch, repo);
    label.append(box, swatch, repo);
    filters.append(label);
  }
}

const sameSupertask = (a, b) => a !== undefined && a.repo === b.repo && a.number === b.number;

function setSupertask(chosen) {
  supertask = sameSupertask(supertask, chosen) ? undefined : chosen;
  render();
}

function tileNode(entry) {
  const node = element("button", undefined, "tile" + (sameSupertask(supertask, entry) ? " selected" : ""));
  node.append(element("div", entry.title), element("div", entry.repo + "#" + entry.number, "ref"));
  const bar = element("div", undefined, "bar");
  const fill = element("div", undefined, "fill");
  fill.style.width = entry.total ? Math.round((100 * entry.closed) / entry.total) + "%" : "0%";
  bar.append(fill);
  node.append(bar, element("div", entry.total === undefined || entry.total === 0 ? "no sub-issues" : entry.closed + "/" + entry.total + " closed", "ref"));
  node.addEventListener("click", () => setSupertask({ repo: entry.repo, number: entry.number }));
  return node;
}

function renderSupertasks() {
  const entries = supertasksOf(snapshot, { repos: enabled });
  if (supertask && !entries.some((entry) => sameSupertask(supertask, entry))) supertask = undefined;
  document.getElementById("supertasks").replaceChildren(element("h2", "Supertasks (" + entries.length + ")"), ...entries.map(tileNode));
  const chip = document.getElementById("chip");
  chip.replaceChildren();
  if (supertask) {
    const clear = badge("children of #" + supertask.number + " ×", "chip");
    clear.addEventListener("click", () => setSupertask(supertask));
    chip.append(clear);
  }
<<<<<<< HEAD
  for (const entry of entries) {
    const progress = supertaskProgress(entry);
    const key = entry.repo + "#" + entry.number;
    select.append(new Option(key + " " + entry.title + progress, key));
  }
  select.value = supertask ? supertask.repo + "#" + supertask.number : "";
  select.addEventListener("change", () => {
    const [repo, number] = select.value.split("#");
    supertask = select.value === "" ? undefined : { repo, number: Number(number) };
    render();
  });
  filters.append(select);
=======
>>>>>>> ed02a3d6 (Board: supertasks are a sidebar of progress tiles that filter the columns (#2335))
}

function render() {
  renderSupertasks();
  const cards = filterCards(boardCards(snapshot), { repos: enabled, supertask });
  const columns = document.getElementById("columns");
  columns.replaceChildren(
    ...truncationNotices(snapshot).map((text) => element("p", text, "notice")),
    ...COLUMNS.map((column) => {
      const mine = cards.filter((card) => card.column === column.id);
      const node = element("section", undefined, "column");
      node.append(element("h2", column.title + " (" + mine.length + ")"), ...mine.map(cardNode));
      return node;
    }),
  );
  const failed = snapshot.projects.filter((project) => "error" in project);
  document.getElementById("status").textContent =
    "Read " + readTime(snapshot.generatedAt) + failed.map((project) => " · " + project.repo + " failed: " + project.error).join("");
}

function isHeld(ticket) {
  return Boolean(ticket.reason);
}

function queueTicketNode(ticket) {
  const node = linkNode("card" + (isHeld(ticket) ? " greyed" : ""), ticket);
  node.append(element("div", ticket.title), element("div", ticket.repo + "#" + ticket.number, "ref"));
  if (ticket.priority) node.append(badge("priority " + ticket.priority));
  if (ticket.size) node.append(badge("size " + ticket.size));
  if (ticket.model) node.append(badge("model " + ticket.model));
  if (ticket.turboable) node.append(badge("turboable"));
  if (ticket.pullRequest) node.append(...pullRequestBadges(ticket.pullRequest));
  if (ticket.blockers.length > 0) node.append(badge("blocked by " + ticket.blockers.join(", "), "warn"));
  if (ticket.reason) node.append(badge(ticket.reason, "warn"));
  return node;
}

function renderQueue() {
  const notice = queueNotice(snapshot);
  document.getElementById("queue").replaceChildren(
    ...(notice === undefined ? [] : [element("p", notice, "notice")]),
    ...truncationNotices(snapshot).map((text) => element("p", text, "notice")),
    ...queueSections(snapshot).map((entry) => {
      const node = element("section");
      if (entry.error !== undefined) {
        node.append(element("h2", entry.repo), element("p", entry.error, "error"));
      } else {
        const held = entry.tickets.filter(isHeld);
        node.append(
          element("h2", entry.repo + " — " + entry.verdict),
          ...entry.tickets.filter((ticket) => !isHeld(ticket)).map(queueTicketNode),
        );
        if (held.length > 0) {
          const fold = element("details");
          fold.append(element("summary", held.length + " held"), ...held.map(queueTicketNode));
          node.append(fold);
        }
      }
      return node;
    }),
  );
}

function selectTab(name) {
  for (const id of ["queue", "board"]) {
    document.getElementById("tab-" + id).setAttribute("aria-selected", String(id === name));
  }
  document.getElementById("queue").hidden = name !== "queue";
  document.getElementById("filters").hidden = name !== "board";
  document.getElementById("supertasks").hidden = name !== "board";
  document.getElementById("columns").hidden = name !== "board";
}
document.getElementById("tab-queue").addEventListener("click", () => selectTab("queue"));
document.getElementById("tab-board").addEventListener("click", () => selectTab("board"));

async function load() {
  let fresh;
  let failure;
  try {
    const response = await fetch("/api/board");
    const body = await response.json().catch(() => undefined);
    if (response.ok && Array.isArray(body?.projects)) fresh = body;
    else failure = body?.error ?? "HTTP " + response.status;
  } catch (error) {
    failure = error.message;
  }
  if (!fresh) {
    document.getElementById("status").textContent = "Refresh failed: " + failure;
    if (!snapshot) {
      document.getElementById("queue").textContent = "Could not load the board: " + failure;
      document.getElementById("columns").textContent = "Could not load the board.";
    }
    return;
  }
  snapshot = fresh;
  const known = new Set(repos);
  repos.clear();
  for (const project of snapshot.projects) {
    repos.add(project.repo);
    if (!known.has(project.repo)) enabled.add(project.repo);
  }
  renderQueue();
  renderFilters();
  render();
}

document.getElementById("refresh").addEventListener("click", load);
load();
</script>
</body>
</html>
`;

/** The page's logic, served at `/board-view.js` from the file the tests import too. */
const BOARD_VIEW = readFileSync(new URL("./board-view.js", import.meta.url), "utf8");

/** Hosts a browser on this machine reaches the board by; any other `Host` is refused, so a page elsewhere cannot rebind its own name to this server. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * The board's HTTP server: `GET /` is the page shell, `GET /board-view.js` its logic and `GET /api/board` is
 * the JSON {@link boardSnapshot} assembles afresh on each request. Nothing
 * else is served, and nothing it serves writes. Not yet listening — callers
 * bind it to the loopback address.
 */
export function boardServer(ports: BoardPorts): Server {
  return createServer((request, response) => {
    const host = (request.headers.host ?? "").replace(/:\d+$/, "");
    if (!LOCAL_HOSTS.has(host)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET" }).end("Method Not Allowed");
      return;
    }
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(BOARD_PAGE);
      return;
    }
    if (path === "/board-view.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(BOARD_VIEW);
      return;
    }
    if (path === "/api/board") {
      boardSnapshot(ports).then(
        (snapshot) => {
          response
            .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify(snapshot));
        },
        (error: unknown) => {
          response
            .writeHead(500, { "content-type": "application/json" })
            .end(JSON.stringify({ error: errorMessage(error) }));
        },
      );
      return;
    }
    response.writeHead(404).end("Not Found");
  });
}
