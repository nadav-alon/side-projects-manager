// PROTOTYPE — throwaway. Viewer for a wayfinder map: day-plan blocks as columns of a dependency graph.
// Run: npm run prototype:wayfinder  → http://localhost:4312/?repo=owner/repo&map=N
// Read-only: every call is a gh GET.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const PORT = Number(process.env.PORT ?? 4312);
const DEFAULT_REPO = "nadav-alon/ltlf-external-knowledge";
const DEFAULT_MAP = 412;
const CACHE_MS = 30_000;

const gh = (path) =>
  new Promise((resolve, reject) =>
    execFile("gh", ["api", path], { maxBuffer: 32 << 20 }, (err, out, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(JSON.parse(out)),
    ),
  );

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
  const [map, subs] = await Promise.all([gh(`${r}/issues/${mapN}`), gh(`${r}/issues/${mapN}/sub_issues?per_page=100`)]);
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
    send(res, 404, "text/plain", "not found");
  } catch (e) {
    send(res, 500, "text/plain", String(e.message ?? e));
  }
}).listen(PORT, () => console.log(`wayfinder viewer (PROTOTYPE): http://localhost:${PORT}/?map=${DEFAULT_MAP}`));
