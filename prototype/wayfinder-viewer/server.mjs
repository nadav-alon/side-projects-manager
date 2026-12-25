// PROTOTYPE — throwaway. Viewer for a wayfinder map: day-plan blocks as columns of a dependency graph.
// Run: npm run prototype:wayfinder  → http://localhost:4312/?repo=owner/repo&map=N
// GitHub is only read (gh GETs). POST /api/launch opens a Windows Terminal tab running claude with the
// prompt for one ticket or block; the client sends only a number, the prompt is built here.
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.PORT ?? 4312);
const DEFAULT_REPO = "nadav-alon/ltlf-external-knowledge";
const DEFAULT_MAP = 412;
const CACHE_MS = 30_000;

const gh = (...args) =>
  new Promise((resolve, reject) =>
    execFile("gh", ["api", ...args], { maxBuffer: 32 << 20 }, (err, out, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(JSON.parse(out)),
    ),
  );

const OPEN_PRS = `query($owner:String!,$name:String!,$endCursor:String){repository(owner:$owner,name:$name){
  pullRequests(states:OPEN,first:100,after:$endCursor){pageInfo{hasNextPage endCursor}
    nodes{number url isDraft closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}}}}`;

/** The open pull requests by the ticket each one closes; a passing mention of a ticket does not count. */
async function openPrs(repo) {
  const [owner, name] = repo.split("/");
  const pages = await gh("graphql", "--paginate", "--slurp", "-f", `query=${OPEN_PRS}`, "-f", `owner=${owner}`, "-f", `name=${name}`);
  const out = {};
  for (const pr of pages.flatMap((p) => p.data.repository.pullRequests.nodes))
    for (const t of pr.closingIssuesReferences.nodes)
      if (t.repository.nameWithOwner === repo) (out[t.number] ??= []).push({ number: pr.number, url: pr.url, draft: pr.isDraft });
  return out;
}

const slim = (i, child) => ({
  number: i.number,
  title: i.title,
  state: i.state,
  url: i.html_url,
  assignees: (i.assignees ?? []).map((a) => a.login),
  labels: (i.labels ?? []).map((l) => l.name),
  body: i.body ?? "",
  child,
  blockedBy: [],
});

/** Splits the map body into its `## ` sections. */
const sections = (body) => {
  const out = {};
  let cur = "_";
  for (const line of body.split("\n")) {
    const h = line.match(/^## (.+)/);
    if (h) cur = h[1].trim();
    else (out[cur] ??= []).push(line);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join("\n").trim()]));
};

/** Day-plan blocks: the numbered lines under "Day plan" in Notes. */
const blocks = (notes) => {
  const lines = notes.split("\n");
  const start = lines.findIndex((l) => /day plan/i.test(l));
  if (start < 0) return [];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    const m = l.match(/^\s+(\d+)\.\s+(.*)$/);
    if (m) out.push({ n: Number(m[1]), text: m[2], refs: [...m[2].matchAll(/#(\d+)/g)].map((r) => Number(r[1])) });
    else if (/^- /.test(l)) break;
  }
  return out;
};

const cache = new Map();

async function loadMap(repo, mapN) {
  const key = `${repo}#${mapN}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const r = `repos/${repo}`;
  const [map, subs, prs] = await Promise.all([gh(`${r}/issues/${mapN}`), gh(`${r}/issues/${mapN}/sub_issues?per_page=100`), openPrs(repo)]);
  const issues = {};
  for (const s of subs) issues[s.number] = slim(s, true);

  const sec = sections(map.body ?? "");
  const plan = blocks(sec.Notes ?? "");
  const fetchIssue = async (n) => {
    if (!issues[n]) issues[n] = slim(await gh(`${r}/issues/${n}`), false);
  };
  await Promise.all(plan.flatMap((b) => b.refs).map(fetchIssue));

  // Blockers for every issue known so far; blockers themselves join the set (one level).
  const deps = async (n) => {
    const bs = await gh(`${r}/issues/${n}/dependencies/blocked_by`).catch(() => []);
    issues[n].blockedBy = bs.map((b) => b.number);
    for (const b of bs) issues[b.number] ??= slim(b, false);
  };
  await Promise.all(Object.keys(issues).map(Number).map(deps));

  for (const i of Object.values(issues)) i.prs = prs[i.number] ?? [];

  const data = {
    repo,
    map: { number: map.number, title: map.title, url: map.html_url, sections: sec },
    blocks: plan,
    issues,
    fetchedAt: new Date().toISOString(),
  };
  cache.set(key, { at: Date.now(), data });
  return data;
}

// ---------- launching a claude session ----------
const LAUNCH_DIR = join(tmpdir(), `wayfinder-viewer-${process.getuid?.() ?? "u"}`);

/** The repo's local clone: ~/side-projects/<owner>/<name>, else ~/<name>, else home. */
const cloneDir = (repo) => {
  const [owner, name] = repo.split("/");
  return [join(homedir(), "side-projects", owner, name), join(homedir(), name)].find(existsSync) ?? homedir();
};

const quoteTitle = (i) => `"${i.title}" (#${i.number})`;

/** The prompt that starts the right phase for a ticket or a day-plan block. */
function promptFor(data, mapN, kind, n) {
  const mapUrl = data.map.url;
  if (kind === "ticket") {
    const i = data.issues[n];
    if (!i) throw new Error(`#${n} is not on the map`);
    if (i.child) return `/wayfinder ${mapUrl} — work the ticket ${quoteTitle(i)}.`;
    const blocks = Object.values(data.issues).filter((x) => x.blockedBy.includes(n)).map(quoteTitle);
    return [
      `Wayfinder map "${data.map.title}" (${mapUrl}) waits on the outside ticket ${quoteTitle(i)}: ${i.url}`,
      blocks.length ? `It blocks: ${blocks.join(", ")}.` : "",
      "Read it, then grill me on the decisions it leaves to me (Skill: grilling), and apply my answers to the tracker.",
      "Decide only; implementation goes to the loop.",
    ].filter(Boolean).join("\n");
  }
  const b = data.blocks.find((x) => x.n === n);
  if (!b) throw new Error(`no block ${n}`);
  const items = b.refs.map((r) => data.issues[r]).filter(Boolean)
    .map((i) => `- ${quoteTitle(i)} — ${i.state === "closed" ? "done" : i.child ? "map ticket: work it per the wayfinder skill" : "outside ticket: grill me on its decisions, apply the answers"}`);
  return [
    `Day-plan block ${n} of wayfinder map "${data.map.title}" (${mapUrl}), one hour of my time: ${b.text}`,
    "Work its open items in order:", ...items,
    "End the block by handing implementation to the loop and listing what it will deliver before the next block.",
  ].join("\n");
}

function launch(repo, data, mapN, kind, n, dry) {
  mkdirSync(LAUNCH_DIR, { recursive: true });
  const stem = join(LAUNCH_DIR, `${kind}-${n}-${Date.now()}`);
  writeFileSync(`${stem}.prompt`, promptFor(data, mapN, kind, n));
  writeFileSync(`${stem}.sh`, `cd '${cloneDir(repo)}'\nexec claude --permission-mode auto "$(cat '${stem}.prompt')"\n`);
  const tab = kind === "ticket" ? `wf-${n}` : `wf-block-${n}`;
  const args = ["-w", "0", "new-tab", "--title", tab, "wsl.exe", "-d", process.env.WSL_DISTRO_NAME ?? "Ubuntu", "--", "zsh", "-li", `${stem}.sh`];
  if (!dry) spawn("wt.exe", args, { detached: true, stdio: "ignore" }).unref();
  return { tab, cwd: cloneDir(repo), prompt: readFileSync(`${stem}.prompt`, "utf8") };
}

/** Only this page may launch: same-origin requests carrying the custom header (a cross-site form can't set it). */
const trustedLaunch = (req) =>
  req.method === "POST" && req.headers["x-wayfinder"] === "1" &&
  (!req.headers.origin || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(req.headers.origin));

const send = (res, code, type, body) => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const repo = url.searchParams.get("repo") ?? DEFAULT_REPO;
  try {
    if (url.pathname === "/") return send(res, 200, "text/html", readFileSync(new URL("./index.html", import.meta.url)));
    if (url.pathname === "/api/map") {
      if (url.searchParams.has("fresh")) cache.clear();
      const data = await loadMap(repo, Number(url.searchParams.get("map") ?? DEFAULT_MAP));
      return send(res, 200, "application/json", JSON.stringify(data));
    }
    if (url.pathname === "/api/comments") {
      const cs = await gh(`repos/${repo}/issues/${Number(url.searchParams.get("n"))}/comments?per_page=100`);
      return send(res, 200, "application/json", JSON.stringify(cs.map((c) => ({ author: c.user.login, at: c.created_at, body: c.body }))));
    }
    if (url.pathname === "/api/launch") {
      if (!trustedLaunch(req)) return send(res, 403, "text/plain", "refused");
      const mapN = Number(url.searchParams.get("map") ?? DEFAULT_MAP);
      const kind = url.searchParams.get("kind") === "block" ? "block" : "ticket";
      const out = launch(repo, await loadMap(repo, mapN), mapN, kind, Number(url.searchParams.get("n")), url.searchParams.has("dry"));
      return send(res, 200, "application/json", JSON.stringify(out));
    }
    send(res, 404, "text/plain", "not found");
  } catch (e) {
    send(res, 500, "text/plain", String(e.message ?? e));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`wayfinder viewer (PROTOTYPE): http://localhost:${PORT}/?map=${DEFAULT_MAP}`));
