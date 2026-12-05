import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { tempHome } from "../testing/index.ts";

const execFileAsync = promisify(execFile);
const entryPoint = path.join(import.meta.dirname, "standup.ts");

describe("the standup command", () => {
  it("prints an empty registry as a JSON array and nothing else", async () => {
    const home = await tempHome("standup-bin");
    await writeFile(path.join(home, "registry.json"), JSON.stringify({ projects: [] }));

    const { stdout, stderr } = await execFileAsync(process.execPath, [entryPoint], {
      env: { ...process.env, SIDE_PROJECTS_MANAGER_HOME: home },
    });

    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), []);
  });
});
