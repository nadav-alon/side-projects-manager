import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  documentStore,
  SELF_UPDATE_FAILURE_ANNOUNCED_FILE,
  SELF_UPDATE_FAILURE_FILE,
} from "./adapters/document-store.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/self-update.sh");
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
}

/** A checkout whose upstream has since moved a file the checkout has also edited locally, so a fast-forward pull cannot apply. */
async function conflictedCheckout(): Promise<{ checkout: string; upstream: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "self-update-"));
  const upstream = path.join(root, "upstream");
  const checkout = path.join(root, "checkout");
  git(root, "init", "-q", "-b", "main", upstream);
  await writeFile(path.join(upstream, "registry.json"), "[]\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-qm", "first");
  git(root, "clone", "-q", upstream, checkout);
  await writeFile(path.join(upstream, "registry.json"), '["a"]\n');
  git(upstream, "commit", "-qam", "second");
  await writeFile(path.join(checkout, "registry.json"), '["local"]\n');
  return { checkout, upstream, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function run(checkout: string): { output: string } {
  const result = spawnSync(SCRIPT, [checkout], {
    env: { ...GIT_ENV, SIDE_PROJECTS_MANAGER_HOME: checkout },
    encoding: "utf8",
  });
  return { output: result.stdout + result.stderr };
}

describe("scripts/self-update.sh", () => {
  it("leaves git's reason for the loop when the pull fails, tells a streak once, and clears on a pull that succeeds", async () => {
    const { checkout, cleanup } = await conflictedCheckout();
    try {
      run(checkout);
      assert.match(await readFile(path.join(checkout, SELF_UPDATE_FAILURE_FILE), "utf8"), /registry\.json/);

      // The real handoff: the store marks it announced, and the next failing pull writes nothing.
      const store = documentStore(checkout);
      const failure = await store.loadSelfUpdateFailure();
      assert.ok(failure !== undefined);
      await store.markSelfUpdateFailureAnnounced(failure);
      run(checkout);
      assert.equal(await store.loadSelfUpdateFailure(), undefined);
      await rm(path.join(checkout, SELF_UPDATE_FAILURE_ANNOUNCED_FILE));

      // The loop announced it: the streak's later failures leave nothing new.
      await rm(path.join(checkout, SELF_UPDATE_FAILURE_FILE), { force: true });
      await writeFile(path.join(checkout, SELF_UPDATE_FAILURE_ANNOUNCED_FILE), "");
      run(checkout);
      assert.ok(!(await readdir(checkout)).includes(SELF_UPDATE_FAILURE_FILE));

      git(checkout, "checkout", "--", "registry.json");
      run(checkout);
      const left = await readdir(checkout);
      assert.ok(!left.includes(SELF_UPDATE_FAILURE_FILE));
      assert.ok(!left.includes(SELF_UPDATE_FAILURE_ANNOUNCED_FILE));
    } finally {
      await cleanup();
    }
  });

  it("changes nothing on a pull that succeeds", async () => {
    const { checkout, cleanup } = await conflictedCheckout();
    try {
      git(checkout, "checkout", "--", "registry.json");
      const before = await readdir(checkout);
      // Nothing on stdout or stderr, so nothing reaches trigger.log.
      assert.equal(run(checkout).output, "");
      assert.deepEqual(await readdir(checkout), before);
    } finally {
      await cleanup();
    }
  });
});

describe("scripts/self-update.sh rebuilding a stale sandbox image", () => {
  /** A checkout one commit behind its upstream, so the pull moves HEAD. */
  async function behindCheckout(): Promise<{ checkout: string; cleanup: () => Promise<void> }> {
    const { checkout, cleanup } = await conflictedCheckout();
    git(checkout, "checkout", "--", "registry.json");
    return { checkout, cleanup };
  }

  function runWith(checkout: string, check: string, build: string): void {
    spawnSync(SCRIPT, [checkout], {
      env: {
        ...GIT_ENV,
        SIDE_PROJECTS_MANAGER_HOME: checkout,
        SIDE_PROJECTS_MANAGER_IMAGE_CHECK: check,
        SIDE_PROJECTS_MANAGER_IMAGE_BUILD: build,
      },
      encoding: "utf8",
    });
  }

  it("rebuilds after a pull that moved the checkout when the image is stale, and not when it is current", async () => {
    const stale = await behindCheckout();
    const current = await behindCheckout();
    try {
      runWith(stale.checkout, "echo Warning: stale", "touch built");
      assert.ok((await readdir(stale.checkout)).includes("built"));
      runWith(current.checkout, "true", "touch built");
      assert.ok(!(await readdir(current.checkout)).includes("built"));
    } finally {
      await stale.cleanup();
      await current.cleanup();
    }
  });

  it("does not check the image when the pull moved nothing", async () => {
    const { checkout, cleanup } = await behindCheckout();
    try {
      runWith(checkout, "true", "true");
      runWith(checkout, "echo Warning: stale", "touch built");
      assert.ok(!(await readdir(checkout)).includes("built"));
    } finally {
      await cleanup();
    }
  });

  it("leaves a failed rebuild's output for the summary to announce once", async () => {
    const { checkout, cleanup } = await behindCheckout();
    try {
      runWith(checkout, "echo Warning: stale", "echo no space left; exit 1");
      const store = documentStore(checkout);
      const failure = await store.loadSelfUpdateFailure();
      assert.match(failure ?? "", /sandbox image rebuild failed[\s\S]*no space left/);
      await store.markSelfUpdateFailureAnnounced(failure ?? "");
      assert.equal(await store.loadSelfUpdateFailure(), undefined);
    } finally {
      await cleanup();
    }
  });
});

describe("scripts/self-update.sh rotating trigger.log", () => {
  /** The cron line's shape: the shell opens the log by name before the script runs. */
  function fire(checkout: string, maxBytes: number): void {
    spawnSync("bash", ["-c", `"${SCRIPT}" "${checkout}" >> "${checkout}/trigger.log" 2>&1`], {
      env: { ...GIT_ENV, SIDE_PROJECTS_MANAGER_HOME: checkout, SIDE_PROJECTS_MANAGER_LOG_MAX_BYTES: String(maxBytes) },
    });
  }

  it("renames a log past the threshold, keeps at most three old files, and keeps the firing's own output in the fresh one", async () => {
    const { checkout, cleanup } = await conflictedCheckout();
    try {
      const log = path.join(checkout, "trigger.log");
      await writeFile(log, "small\n");
      fire(checkout, 100);
      assert.ok(!(await readdir(checkout)).includes("trigger.log.1"), "under the threshold nothing rotates");

      for (const generation of ["a", "b", "c", "d"]) {
        await writeFile(log, `${generation}${"x".repeat(200)}\n`);
        fire(checkout, 100);
      }
      const files = (await readdir(checkout)).filter((name) => name.startsWith("trigger.log")).sort();
      assert.deepEqual(files, ["trigger.log", "trigger.log.1", "trigger.log.2", "trigger.log.3"]);
      assert.match(await readFile(`${log}.1`, "utf8"), /^dx/);
      assert.match(await readFile(`${log}.3`, "utf8"), /^bx/);
      // The failed pull's reason, written by the rotating firing itself, is in the fresh log.
      assert.match(await readFile(log, "utf8"), /registry\.json/);
    } finally {
      await cleanup();
    }
  });

  it("leaves the log alone while a live invocation holds the lease, and rotates once the holder is gone", async () => {
    const { checkout, cleanup } = await conflictedCheckout();
    try {
      const log = path.join(checkout, "trigger.log");
      await writeFile(log, `${"x".repeat(200)}\n`);
      await writeFile(path.join(checkout, "invocation.lease"), String(process.pid));
      fire(checkout, 100);
      assert.ok(!(await readdir(checkout)).includes("trigger.log.1"), "a live holder's log is not renamed under it");

      await writeFile(path.join(checkout, "invocation.lease"), "2147483646");
      fire(checkout, 100);
      assert.ok((await readdir(checkout)).includes("trigger.log.1"), "a dead holder's lease does not block rotation");
    } finally {
      await cleanup();
    }
  });

  it("keeps as many old files as the readers reach into", async () => {
    const script = await readFile(SCRIPT, "utf8");
    const reader = await readFile(path.resolve(import.meta.dirname, "../mods/manager-home/reader.ts"), "utf8");
    const kept = /^\s*keep=(\d+)$/m.exec(script)?.[1];
    const reached = /ROTATED_TRIGGER_LOGS = (\d+)/.exec(reader)?.[1];
    assert.ok(kept !== undefined && kept === reached, `script keeps ${kept}, reader reaches ${reached}`);
  });
});
