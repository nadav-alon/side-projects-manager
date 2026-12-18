import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import type { Checkout } from "../ports/checkout.ts";
import { hardenedEnv, hostGit } from "./hardened-git.ts";

const run = promisify(execFile);

/** A clone of a local upstream, with every program-naming setting below pointing at a spy. */
async function spiedClone(): Promise<{ clone: Checkout; ran: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "hardened-git-"));
  const upstream = path.join(root, "upstream");
  const clone = path.join(root, "clone");
  const marks = await mkdtemp(path.join(tmpdir(), "hardened-git-ran-"));
  const spy = path.join(root, "spy.sh");
  await writeFile(spy, `#!/bin/sh\necho spy >> '${marks}/ran'\nexit 1\n`);
  await chmod(spy, 0o755);
  await run("git", ["init", "--quiet", "--initial-branch=main", upstream]);
  await run("git", ["-C", upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "one"]);
  await run("git", ["clone", "--quiet", upstream, clone]);
  for (const key of [
    "remote.origin.uploadpack",
    "remote.origin.receivepack",
    "core.alternateRefsCommand",
    "core.gitProxy",
    "credential.helper",
    "filter.a=b.clean",
  ]) {
    await run("git", ["-C", clone, "config", key, spy]);
  }
  return { clone: clone as Checkout, ran: marks };
}

describe("hostGit", () => {
  it("fetches, lists and pushes against a local-path remote without running a clone's programs", async () => {
    const { clone, ran } = await spiedClone();

    await hostGit(clone, ["fetch", "--quiet", "origin"]);
    const { stdout } = await hostGit(clone, ["ls-remote", "origin", "refs/heads/main"]);
    await hostGit(clone, ["push", "--quiet", "origin", "HEAD:refs/heads/other"]);

    assert.match(stdout, /refs\/heads\/main/);
    assert.deepEqual(await readdir(ran), []);
  });

  it("applies the host's own trusted settings over the neutralised ones", async () => {
    const { clone } = await spiedClone();

    const { stdout } = await hostGit(clone, ["config", "credential.helper"], {
      trusted: { "credential.helper": "!host-helper" },
    });

    assert.equal(stdout.trim(), "!host-helper");
  });

  it("keeps a trusted credential helper in force over a host-scoped helper from the host's global config", async () => {
    const { clone } = await spiedClone();
    const root = await mkdtemp(path.join(tmpdir(), "hardened-git-global-"));
    const global = path.join(root, "gitconfig");
    // What `gh auth setup-git` leaves beside a general helper: both get neutralised, and the
    // host-scoped empty value must not land after the trusted helper and reset it.
    await writeFile(
      global,
      "[credential]\n\thelper = general\n[credential \"https://github.com\"]\n\thelper =\n\thelper = host-scoped\n",
    );
    const previous = process.env["GIT_CONFIG_GLOBAL"];
    process.env["GIT_CONFIG_GLOBAL"] = global;
    try {
      const env = await hardenedEnv(clone, {
        "credential.helper": "!f() { echo username=u; echo password=trusted; }; f",
      });
      const filled = spawnSync("git", ["-C", clone, "credential", "fill"], {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        input: "protocol=https\nhost=github.com\n\n",
        encoding: "utf8",
      });

      assert.match(filled.stdout, /^password=trusted$/m, filled.stderr);
    } finally {
      if (previous === undefined) {
        delete process.env["GIT_CONFIG_GLOBAL"];
      } else {
        process.env["GIT_CONFIG_GLOBAL"] = previous;
      }
    }
  });
});
