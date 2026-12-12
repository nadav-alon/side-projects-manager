import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";

import { boardSnapshot, type BoardPorts } from "./board.ts";
import type { UsageSnapshot } from "./adapters/usage-snapshot.ts";
import { errorMessage } from "./error-message.ts";

/**
 * The page shell `GET /` serves: a Queue tab (the default), a Board tab and a Landed tab drawn from `/api/board` by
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
  :root {
    color-scheme: light dark;
    --bg: #f4f5f7; --surface: #fff; --column: #e9ecef; --line: #d0d7de; --text: #1f2328; --dim: #57606a;
    --accent: #0969da; --accent-soft: #b6e3ff; --progress: #1a7f37; --error: #b00;
    --notice-bg: #fff8c5; --notice-line: #d4a72c;
    --badge-info: #ddf4ff; --badge-warn: #ffebe9; --badge-ok: #dafbe1; --badge-chip: #fbefff;
    --shadow: #8c959f66;
    --usage-warn: #9a6700; --usage-critical: #cf222e;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d1117; --surface: #161b22; --column: #1c2128; --line: #30363d; --text: #e6edf3; --dim: #8b949e;
      --accent: #58a6ff; --accent-soft: #1f6feb; --progress: #3fb950; --error: #ff7b72;
      --notice-bg: #3b2e00; --notice-line: #9e6a03;
      --badge-info: #12304f; --badge-warn: #4c1d1d; --badge-ok: #12361f; --badge-chip: #3a1f4a;
      --shadow: #010409cc;
      --usage-warn: #d29922; --usage-critical: #ff7b72;
    }
  }
  body { font: 14px system-ui, sans-serif; margin: 0; background: var(--bg); color: var(--text); }
  header { position: sticky; top: 0; z-index: 2; display: flex; gap: 1rem; align-items: center; padding: .5rem 1rem; background: var(--surface); border-bottom: 1px solid var(--line); }
  nav button { color: inherit; border: 0; background: none; font: inherit; padding: .4rem .8rem; cursor: pointer; }
  nav button::after { content: ""; display: block; height: 2px; margin-top: .2rem; background: var(--accent); border-radius: 1px; transform: scaleX(0); transition: transform .25s cubic-bezier(.2, .8, .2, 1); }
  nav button[aria-selected="true"] { font-weight: 600; }
  nav button[aria-selected="true"]::after { transform: scaleX(1); }
  [hidden] { display: none !important; }
  #usage { display: flex; gap: .75rem; font-variant-numeric: tabular-nums; }
  .meter.muted { color: var(--dim); }
  .meter.dimmed { opacity: .55; }
  .meter.warn { color: var(--usage-warn); }
  .meter.critical { color: var(--usage-critical); font-weight: 600; }
  #filters { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; padding: .5rem 1rem; }
  #projects { display: flex; flex-wrap: wrap; gap: .75rem; }
  #filters label { display: inline-flex; gap: .25rem; align-items: center; background: var(--surface); border: 1px solid var(--line); border-radius: 1rem; padding: .1rem .6rem; }
  #columns { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: .75rem; align-items: start; flex: 1; min-width: 0; }
  #columns.with-parked { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .column { background: var(--column); border-radius: 6px; padding: .5rem; }
  .column h2 { font-size: 1rem; margin: 0 0 .5rem; }
  .card { display: block; background: var(--surface); border: 1px solid var(--line); border-left: 5px solid var(--project, var(--line)); border-radius: 6px; padding: .5rem; margin-bottom: .5rem; color: inherit; text-decoration: none; transition: transform .18s ease, box-shadow .18s ease; }
  .card:hover, .tile:hover { transform: translateY(-2px); box-shadow: 0 6px 14px -6px var(--shadow), -3px 0 12px -6px var(--project, var(--accent)); }
  .swatch { display: inline-block; width: .7rem; height: .7rem; border-radius: 50%; background: var(--project, var(--line)); }
  .card.blocked, .card.greyed { opacity: .55; }
  .card.blocking { opacity: 1; outline: 2px solid var(--error); outline-offset: 2px; }
  .error { color: var(--error); }
  #columns > .notice { grid-column: 1 / -1; margin: 0; }
  .notice { background: var(--notice-bg); border: 1px solid var(--notice-line); border-radius: 6px; padding: .5rem .75rem; }
  #queue { padding: 0 1rem 1rem; }
  .ref { color: var(--dim); font-size: .85em; }
  .badge { display: inline-block; font-size: .75em; border-radius: .6rem; padding: 0 .5rem; margin: .2rem .2rem 0 0; background: var(--badge-info); }
  .badge.warn { background: var(--badge-warn); }
  .badge.ok { background: var(--badge-ok); }
  .badge.chip { background: var(--badge-chip); }
  button.badge { color: var(--text); border: 0; font: inherit; font-size: .75em; cursor: pointer; }
  #landed { padding: 0 1rem 1rem; max-width: 50rem; }
  #landed h2 { font-size: 1rem; margin: 1rem 0 .5rem; }
  .win { display: block; background: var(--surface); border: 1px solid var(--line); border-left: 5px solid var(--project, var(--line)); border-radius: 6px; padding: .5rem; margin-bottom: .5rem; color: inherit; text-decoration: none; }
  .win.super { font-size: 1.2rem; padding: 1rem; border-left-width: 8px; }
  .win p { margin: .3rem 0 0; }
  #board { display: flex; gap: .75rem; align-items: start; padding: 0 1rem 1rem; }
  #supertasks { flex: 0 0 15rem; }
  #supertasks h2 { font-size: 1rem; margin: 0 0 .5rem; }
  .tile { color: inherit; display: block; width: 100%; text-align: left; font: inherit; background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: .5rem; margin-bottom: .5rem; cursor: pointer; }
  .tile.selected { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
  .bar { height: .4rem; background: var(--line); border-radius: .2rem; margin: .3rem 0 .1rem; }
  .bar .fill { height: 100%; background: var(--progress); border-radius: .2rem; }
  .tile { transition: transform .18s ease, box-shadow .18s ease, border-color .25s ease; }
  .card.blocked { background-image: repeating-linear-gradient(135deg, transparent 0 9px, var(--column) 9px 18px); }
  .badge.pending { animation: breathe 1.6s ease-in-out infinite; }
  .card.next { border-color: transparent; border-left-color: var(--project, var(--line)); background: linear-gradient(var(--surface), var(--surface)) padding-box, linear-gradient(90deg, var(--accent), var(--progress), var(--accent-soft), var(--accent)) border-box; background-size: 100% 100%, 300% 100%; animation: flow 4s linear infinite; }
  .card.landed { animation: landed 1.4s ease-out 2; }
  #refresh .spin { display: inline-block; }
  body.loading #refresh .spin { animation: spin .8s linear infinite; }
  body.loading header::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: linear-gradient(90deg, transparent, var(--accent), transparent); background-size: 40% 100%; background-repeat: no-repeat; animation: sweep 1.1s ease-in-out infinite; }
  .skeleton { height: 3.2rem; margin: .5rem 0; border-radius: 6px; background: linear-gradient(90deg, var(--column) 25%, var(--surface) 50%, var(--column) 75%); background-size: 200% 100%; animation: shimmer 1.3s linear infinite; }
  .confetti { position: fixed; z-index: 10; width: .45rem; height: .7rem; border-radius: 1px; pointer-events: none; background: var(--project, var(--accent)); }
  .confetti.alt { background: var(--progress); }
  .confetti.third { background: var(--accent); border-radius: 50%; width: .45rem; height: .45rem; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes sweep { from { background-position: -40% 0; } to { background-position: 140% 0; } }
  @keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
  @keyframes breathe { 50% { opacity: .45; } }
  @keyframes flow { to { background-position: 0 0, 300% 0; } }
  @keyframes landed { from { box-shadow: 0 0 0 4px var(--project, var(--accent)); } to { box-shadow: 0 0 0 14px transparent; } }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
  }
</style>
</head>
<body>
<header>
  <nav role="tablist">
    <button role="tab" id="tab-queue" aria-selected="true">Queue</button>
    <button role="tab" id="tab-board" aria-selected="false">Board</button>
    <button role="tab" id="tab-landed" aria-selected="false">Landed</button>
  </nav>
  <button id="parked-toggle" aria-pressed="false" hidden></button>
  <button id="refresh"><span class="spin" aria-hidden="true">↻</span> Refresh</button>
  <span id="status"></span>
  <span id="usage" aria-label="Provider usage"></span>
</header>
<main id="queue"><p>Loading…</p><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></main>
<div id="filters" hidden><span id="projects"></span><span id="chip"></span></div>
<main id="landed" hidden></main>
<div id="board">
  <aside id="supertasks" hidden></aside>
  <main id="columns" hidden></main>
</div>
<script type="module">
import { loadShowParked, saveShowParked, visibleColumns, parkedToggleLabel, boardCards, filterCards, truncationNotices, landedTail, landedFailures, columnHeading, queueNotice, projectColour, usageMeters, queueSections, landedDays, readTime, supertaskProgress, supertasksOf } from "/board-view.js";

const repos = new Set();
let snapshot;
const enabled = new Set();
let supertask;

const parkedStorage = { getItem: (key) => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) };
let showParked = loadShowParked(parkedStorage);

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
    badge("checks " + pullRequest.checks, pullRequest.checks === "red" ? "warn" : pullRequest.checks === "green" ? "ok" : "pending"),
    ...(pullRequest.needsRebase ? [badge("needs-rebase", "warn")] : []),
  ];
}

/**
 * Tags a card with its ticket's \`repo#number\`, and a blocked one with its blockers' too, so hovering
 * or focusing it can outline the cards that block it.
 */
function keyed(node, ticket, blockerKeys) {
  node.dataset.ticket = ticket.repo + "#" + ticket.number;
  if (blockerKeys.length > 0) node.dataset.blockers = blockerKeys.join(" ");
  return node;
}

function cardNode(card) {
  const node = keyed(linkNode("card" + (card.blocked ? " blocked" : ""), card), card, card.blockerKeys ?? []);
  node.append(element("div", card.title), element("div", card.repo + "#" + card.number, "ref"));
  if (card.kind !== "implementation") node.append(badge(card.kind));
  if (card.parent) {
    const chip = element("button", "↑ " + (card.parent.title ?? "#" + card.parent.number), "badge chip");
    chip.addEventListener("click", (event) => {
      const parent = { repo: card.repo, number: card.parent.number };
      if (!supertasksOf(snapshot, { repos: enabled }).some((entry) => sameSupertask(parent, entry))) return;
      event.preventDefault();
      event.stopPropagation();
      selectSupertask(parent);
    });
    node.append(chip);
  }
  if (card.priority) node.append(badge("priority " + card.priority));
  if (card.size) node.append(badge("size " + card.size));
  if (card.model) node.append(badge("model " + card.model));
  if (card.turboable) node.append(badge("turboable"));
  if (card.needsGrilling) node.append(badge("needs-grilling"));
  if (card.noTriageLabel) node.append(badge("no triage label"));
  for (const kind of card.machineTickets) node.append(badge(kind));
  if (card.pullRequest) node.append(...pullRequestBadges(card.pullRequest));
  if (card.blocked) node.append(badge("blocked by " + card.blockers.join(", "), "warn"));
  return node;
}

function renderProjects() {
  const projects = document.getElementById("projects");
  projects.replaceChildren();
  for (const repo of repos) {
    const label = element("label");
    const box = element("input");
    box.type = "checkbox";
    box.checked = enabled.has(repo);
    box.addEventListener("change", () => {
      box.checked ? enabled.add(repo) : enabled.delete(repo);
      render();
      renderLanded();
    });
    const swatch = element("span", undefined, "swatch");
    paint(swatch, repo);
    label.append(box, swatch, repo);
    projects.append(label);
  }
}

const sameSupertask = (a, b) => a !== undefined && a.repo === b.repo && a.number === b.number;

function setSupertask(chosen) {
  supertask = sameSupertask(supertask, chosen) ? undefined : chosen;
  render();
}

function selectSupertask(chosen) {
  supertask = chosen;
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
    const clear = element("button", "children of #" + supertask.number + " ×", "badge chip");
    clear.addEventListener("click", () => setSupertask(supertask));
    chip.append(clear);
  }
}

function render() {
  animated(document.getElementById("board"), draw);
}

function draw() {
  renderSupertasks();
  const cards = filterCards(boardCards(snapshot), { repos: enabled, supertask });
  const columns = document.getElementById("columns");
  const shown = visibleColumns(showParked);
  columns.classList.toggle("with-parked", showParked);
  const toggle = document.getElementById("parked-toggle");
  toggle.textContent = parkedToggleLabel(cards);
  toggle.setAttribute("aria-pressed", String(showParked));
  columns.replaceChildren(
    ...truncationNotices(snapshot).map((text) => element("p", text, "notice")),
    ...shown.map((column) => {
      const mine = cards.filter((card) => card.column === column.id);
      const node = element("section", undefined, "column");
      node.append(element("h2", columnHeading(column, mine.length, snapshot, enabled)), ...mine.map(cardNode));
      return node;
    }),
  );
  const failed = snapshot.projects.filter((project) => "error" in project);
  document.getElementById("status").textContent =
    "Read " + readTime(snapshot.generatedAt) + failed.map((project) => " · " + project.repo + " failed: " + project.error).join("");
}

function renderLanded() {
  const days = landedDays(snapshot, { repos: enabled });
  document.getElementById("landed").replaceChildren(
    ...(days.length === 0 ? [element("p", "Nothing has landed in the last 30 days.", "notice")] : []),
    ...days.flatMap(({ day, entries }) => [
      element("h2", day),
      ...entries.map((entry) => {
        const node = linkNode("win" + (entry.supertask ? " super" : ""), entry);
        node.append(element("div", entry.repo + "#" + entry.number + " · " + entry.title, "ref"), element("p", entry.announcement));
        return node;
      }),
    ]),
    ...[landedTail(snapshot, enabled)].flatMap((text) => (text === undefined ? [] : [element("p", text, "ref")])),
    ...landedFailures(snapshot, enabled).map((text) => element("p", text, "error")),
  );
}

function isHeld(ticket) {
  return Boolean(ticket.reason);
}

function queueTicketNode(ticket) {
  const node = keyed(linkNode("card" + (isHeld(ticket) ? " greyed" : ""), ticket), ticket, ticket.blockers);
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
  animated(document.getElementById("queue"), drawQueue);
}

function drawQueue() {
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
          ...entry.tickets.filter((ticket) => !isHeld(ticket)).map((ticket, index) => {
            const node = queueTicketNode(ticket);
            // The ticket the loop takes next shimmers.
            if (index === 0 && entry.verdict === "selected next") node.classList.add("next");
            return node;
          }),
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

// Motion. A card, queue ticket or supertask tile is known across redraws by its kind and its
// "repo#number": one that stayed glides from where it was, a new one rises in, one that went fades
// where it stood. Under a reduced-motion preference nothing moves but the drawing itself.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const EASE = "cubic-bezier(.2, .8, .2, 1)";
const MOVING = ".card, .tile";
/** Each card's column at the last load; undefined before the first. */
let columnsSeen;
/** Cards that changed column (or appeared) at this load, by key: their new column. Cleared once drawn. */
const arrivals = new Map();
/** Cards that reached Done and have not yet been seen to: they celebrate once the Board tab shows them. */
const cheers = new Set();
const fillsSeen = new Map();
const headingsSeen = new Map();

const keyOf = (node) => node.className.split(" ")[0] + ":" + (node.querySelector(".ref")?.textContent ?? "");
const shown = (rect) => rect.width > 0 && rect.height > 0;

function measure(root) {
  const placed = new Map();
  for (const node of root.querySelectorAll(MOVING)) {
    const rect = node.getBoundingClientRect();
    if (shown(rect)) placed.set(keyOf(node), { node, rect });
  }
  return placed;
}

/** Redraws root by redraw, then animates what moved, came or went, and the headings whose text changed. */
function animated(root, redraw) {
  const before = calm.matches ? new Map() : measure(root);
  redraw();
  let entering = 0;
  const present = new Set();
  for (const node of root.querySelectorAll(MOVING)) {
    const key = keyOf(node);
    present.add(key);
    if (arrivals.has(key)) node.classList.add("landed");
    if (arrivals.get(key) === "done" && node.closest("#columns")) cheers.add(key);
    const fill = node.querySelector(".fill");
    if (fill) {
      const from = fillsSeen.get(key) ?? "0%";
      fillsSeen.set(key, fill.style.width);
      if (!calm.matches && from !== fill.style.width) fill.animate([{ width: from }, { width: fill.style.width }], { duration: 900, easing: EASE });
    }
    if (calm.matches) continue;
    const rect = node.getBoundingClientRect();
    if (!shown(rect)) continue;
    const was = before.get(key);
    if (!was) {
      node.animate(
        [{ opacity: 0, transform: "translateY(10px) scale(.97)" }, { opacity: 1, transform: "none" }],
        { duration: 380, delay: Math.min(entering++ * 22, 500), easing: EASE, fill: "backwards" },
      );
      continue;
    }
    const dx = was.rect.left - rect.left;
    const dy = was.rect.top - rect.top;
    if (dx || dy) node.animate([{ transform: "translate(" + dx + "px, " + dy + "px)" }, { transform: "none" }], { duration: 520, easing: EASE });
  }
  for (const [key, { node, rect }] of before) {
    if (!present.has(key)) fade(node, rect);
  }
  root.querySelectorAll("h2").forEach((heading, index) => {
    const key = root.id + index;
    const was = headingsSeen.get(key);
    headingsSeen.set(key, heading.textContent);
    if (!calm.matches && was !== undefined && was !== heading.textContent) {
      heading.animate([{ transform: "scale(1)" }, { transform: "scale(1.12)", color: "var(--accent)" }, { transform: "scale(1)" }], { duration: 450, easing: EASE });
    }
  });
  setTimeout(celebrate, 480);
}

/** Lets a node that left fade out where it stood, above the redrawn page. */
function fade(node, rect) {
  node.classList.remove("landed", "next");
  Object.assign(node.style, {
    position: "fixed", boxSizing: "border-box", left: rect.left + "px", top: rect.top + "px", width: rect.width + "px",
    margin: "0", pointerEvents: "none", zIndex: "3",
  });
  document.body.append(node);
  const gone = () => node.remove();
  node.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.92)" }], { duration: 280, easing: "ease-in" }).finished.then(gone, gone);
}

/** Watches the cards that reached Done until they scroll into view, which bursts their confetti. */
const watcher = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting, boundingClientRect } of entries) {
    if (!isIntersecting || !cheers.delete(keyOf(target))) continue;
    watcher.unobserve(target);
    if (!calm.matches) burst(boundingClientRect, target.style.getPropertyValue("--project"));
  }
}, { threshold: 0.6 });

/** Bursts confetti in its project's colour from each card that reached Done, once the card is on screen. */
function celebrate() {
  watcher.disconnect();
  for (const node of document.querySelectorAll("#columns .card")) {
    if (cheers.has(keyOf(node))) watcher.observe(node);
  }
}

function burst(rect, colour) {
  const BITS = 22;
  for (let i = 0; i < BITS; i++) {
    const bit = element("span", undefined, "confetti" + ["", " alt", " third"][i % 3]);
    bit.style.setProperty("--project", colour);
    bit.style.left = rect.left + rect.width / 2 + "px";
    bit.style.top = rect.top + rect.height / 2 + "px";
    document.body.append(bit);
    const angle = (2 * Math.PI * i) / BITS + Math.random() * 0.4;
    const reach = 50 + Math.random() * 80;
    const dx = Math.cos(angle) * reach;
    const dy = Math.sin(angle) * reach - 35;
    const spin = Math.round(Math.random() * 720 - 360);
    const gone = () => bit.remove();
    bit.animate(
      [
        { transform: "translate(-50%, -50%) rotate(0deg)", opacity: 1 },
        { transform: "translate(" + dx + "px, " + dy + "px) rotate(" + spin / 2 + "deg)", opacity: 1, offset: 0.55 },
        { transform: "translate(" + dx * 1.15 + "px, " + (dy + 70) + "px) rotate(" + spin + "deg)", opacity: 0 },
      ],
      { duration: 1100 + Math.random() * 500, easing: "cubic-bezier(.15, .7, .3, 1)" },
    ).finished.then(gone, gone);
  }
}

/** Rises a tab's panel in as it is shown, its cards and tiles in a quick cascade. */
function rise(panels) {
  if (calm.matches) return;
  let index = 0;
  for (const panel of panels) {
    panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
    for (const node of panel.querySelectorAll(MOVING)) {
      node.animate(
        [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }],
        { duration: 300, delay: Math.min(index++ * 12, 300), easing: EASE, fill: "backwards" },
      );
    }
  }
}

/** Notes which cards changed column, or are new, since the last load, for the redraw to mark. */
function noteArrivals() {
  const columns = new Map(boardCards(snapshot).map((card) => ["card:" + card.repo + "#" + card.number, card.column]));
  arrivals.clear();
  if (columnsSeen !== undefined) {
    for (const [key, column] of columns) {
      const was = columnsSeen.get(key);
      if (was !== column) arrivals.set(key, was === undefined ? "new" : column);
    }
  }
  columnsSeen = columns;
}

function selectTab(name) {
  for (const id of ["queue", "board", "landed"]) {
    document.getElementById("tab-" + id).setAttribute("aria-selected", String(id === name));
  }
  document.getElementById("queue").hidden = name !== "queue";
  document.getElementById("landed").hidden = name !== "landed";
  document.getElementById("filters").hidden = name === "queue";
  document.getElementById("chip").hidden = name !== "board";
  document.getElementById("supertasks").hidden = name !== "board";
  document.getElementById("columns").hidden = name !== "board";
  document.getElementById("parked-toggle").hidden = name !== "board";
  rise(name === "queue" ? [document.getElementById("queue")] : [document.getElementById("filters"), document.getElementById(name)]);
  if (name === "board") setTimeout(celebrate, 350);
}
document.getElementById("parked-toggle").addEventListener("click", () => {
  showParked = !showParked;
  saveShowParked(parkedStorage, showParked);
  if (!snapshot) return;
  render();
});
document.getElementById("tab-queue").addEventListener("click", () => selectTab("queue"));
document.getElementById("tab-board").addEventListener("click", () => selectTab("board"));
document.getElementById("tab-landed").addEventListener("click", () => selectTab("landed"));

async function load() {
  let fresh;
  let failure;
  const refresh = document.getElementById("refresh");
  document.body.classList.add("loading");
  refresh.disabled = true;
  try {
    const response = await fetch("/api/board");
    const body = await response.json().catch(() => undefined);
    if (response.ok && Array.isArray(body?.projects)) fresh = body;
    else failure = body?.error ?? "HTTP " + response.status;
  } catch (error) {
    failure = error.message;
  } finally {
    document.body.classList.remove("loading");
    refresh.disabled = false;
  }
  if (!fresh) {
    document.getElementById("status").textContent = "Refresh failed: " + failure;
    if (!snapshot) {
      document.getElementById("queue").textContent = "Could not load the board: " + failure;
      document.getElementById("columns").textContent = "Could not load the board.";
      document.getElementById("landed").textContent = "Could not load the board.";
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
  noteArrivals();
  renderQueue();
  renderLanded();
  renderProjects();
  render();
  arrivals.clear();
}

document.getElementById("refresh").addEventListener("click", load);

/** Outlines, or stops outlining, every shown card that blocks the card \`event\` entered or left. */
function showBlockers(event, on) {
  const card = event.target.closest?.("[data-blockers]");
  if (!card || card.contains(event.relatedTarget)) return;
  const keys = new Set(card.dataset.blockers.split(" "));
  for (const node of document.querySelectorAll("[data-ticket]")) {
    if (keys.has(node.dataset.ticket)) node.classList.toggle("blocking", on);
  }
}
document.addEventListener("mouseover", (event) => showBlockers(event, true));
document.addEventListener("mouseout", (event) => showBlockers(event, false));
document.addEventListener("focusin", (event) => showBlockers(event, true));
document.addEventListener("focusout", (event) => showBlockers(event, false));

// A pull that changes the board restarts its server with the new page; an open tab watches the page's version
// and reloads onto it, keeping its tab and the projects switched off. Only the version is read, never GitHub.
const VERSION_MS = 5000;
const KEPT = "board-view-state";
let version;

async function currentVersion() {
  try {
    const response = await fetch("/api/version", { cache: "no-store" });
    return response.ok ? (await response.json()).version : undefined;
  } catch {
    return undefined;
  }
}

async function watchVersion() {
  if (document.hidden) return;
  const now = await currentVersion();
  if (now === undefined) return;
  if (version === undefined) version = now;
  else if (now !== version) {
    const tab = ["board", "landed"].find((id) => document.getElementById("tab-" + id).getAttribute("aria-selected") === "true") ?? "queue";
    sessionStorage.setItem(KEPT, JSON.stringify({ tab, off: [...repos].filter((repo) => !enabled.has(repo)) }));
    location.reload();
  }
}

// The usage meters read GET /api/usage every minute, not the board's GitHub data; between reads the countdown
// ticks from the last snapshot. A hidden tab makes no request.
const USAGE_MS = 60000;
const TICK_MS = 15000;
let usage;

function renderUsage() {
  if (usage === undefined) return;
  document.getElementById("usage").replaceChildren(
    ...usageMeters(usage, Date.now()).map((meter) => {
      const node = element("span", meter.text + (meter.age ? " · " + meter.age : ""), "meter " + meter.level);
      node.classList.toggle("muted", meter.muted);
      node.classList.toggle("dimmed", meter.dimmed);
      return node;
    }),
  );
}

async function fetchUsage() {
  if (document.hidden) return;
  try {
    const response = await fetch("/api/usage", { cache: "no-store" });
    if (response.ok) usage = await response.json();
  } catch {}
  renderUsage();
}

const kept = JSON.parse(sessionStorage.getItem(KEPT) ?? "null");
sessionStorage.removeItem(KEPT);
if (kept) {
  for (const repo of kept.off ?? []) repos.add(repo);
  if (kept.tab === "board" || kept.tab === "landed") selectTab(kept.tab);
}
watchVersion();
setInterval(watchVersion, VERSION_MS);
document.addEventListener("visibilitychange", watchVersion);
fetchUsage();
setInterval(fetchUsage, USAGE_MS);
setInterval(renderUsage, TICK_MS);
document.addEventListener("visibilitychange", fetchUsage);
load();
</script>
</body>
</html>
`;

/** The page's logic, served at `/board-view.js` from the file the tests import too, read afresh on each request so a pull shows at once. */
const boardView = (): string => readFileSync(new URL("./board-view.js", import.meta.url), "utf8");

/**
 * What the page and its logic `view` are, as `GET /api/version` answers it: an open page that sees it change
 * reloads, so a pull that changes the board reaches a tab left open.
 */
export function pageVersion(view: string): string {
  return createHash("sha256").update(BOARD_PAGE).update("\0").update(view).digest("hex").slice(0, 16);
}

/** Hosts a browser on this machine reaches the board by; any other `Host` is refused, so a page elsewhere cannot rebind its own name to this server. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** What the board server reads: the board's ports, and the usage snapshot `GET /api/usage` answers. */
export interface BoardServerPorts extends BoardPorts {
  /** The stored usage snapshot; empty when none has been recorded. */
  usage(): UsageSnapshot;
}

/**
 * The board's HTTP server: `GET /` is the page shell, `GET /board-view.js` its logic, `GET /api/board` is
 * the JSON {@link boardSnapshot} assembles afresh on each request, and `GET /api/usage` answers the stored
 * usage snapshot (empty when none is recorded). Nothing
 * else is served, and nothing it serves writes. Not yet listening — callers
 * bind it to the loopback address.
 */
export function boardServer(ports: BoardServerPorts): Server {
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
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(boardView());
      return;
    }
    if (path === "/api/version") {
      response
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ version: pageVersion(boardView()) }));
      return;
    }
    if (path === "/api/usage") {
      response
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify(ports.usage()));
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
