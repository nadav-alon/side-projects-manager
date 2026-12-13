import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { CHECKOUT_ROOT } from "./sandbox-image.ts";
import { unpinnedInstalls } from "./sandbox-pins.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const SHA = "b".repeat(40);

describe("unpinnedInstalls", () => {
  it("finds nothing unpinned in this repo's Dockerfile", async () => {
    const dockerfile = await readFile(path.join(CHECKOUT_ROOT, "Dockerfile"), "utf8");
    assert.deepEqual(unpinnedInstalls(dockerfile), []);
  });

  it("accepts a fully pinned image", () => {
    const dockerfile = [
      `FROM node:22-slim@${DIGEST} AS base`,
      "ARG TOOL_VERSION=1.2.3",
      "RUN apt-get update && apt-get install -y --no-install-recommends \\",
      "      git=1:2.39.5 \\",
      "    && npm install -g \"@scope/tool@${TOOL_VERSION}\" other@4.5.6",
      `COPY --from=temurin@${DIGEST} /a /a`,
      `RUN claude plugin install x@y && test ${SHA} = z`,
      "RUN curl -o k https://x && echo \"abc  k\" | sha256sum -c -",
    ].join("\n");
    assert.deepEqual(unpinnedInstalls(dockerfile), []);
  });

  it("flags a base image pinned by tag only", () => {
    assert.equal(unpinnedInstalls("FROM node:22-slim").length, 1);
  });

  it("flags a copied image pinned by tag only", () => {
    assert.equal(unpinnedInstalls("COPY --from=eclipse-temurin:21-jre /a /a").length, 1);
  });

  it("does not ask a stage reference for a digest", () => {
    assert.deepEqual(
      unpinnedInstalls(`FROM node@${DIGEST} AS build\nFROM node@${DIGEST}\nCOPY --from=build /o /a`),
      [],
    );
  });

  it("flags an apt package with no version", () => {
    assert.equal(unpinnedInstalls("RUN apt-get install -y --no-install-recommends jq").length, 1);
  });

  it("flags an npm package with no version, a tag, a range, or a floating build argument", () => {
    for (const run of [
      "RUN npm install -g tool",
      "RUN npm install -g tool@latest",
      "RUN npm install -g tool@^1.2.3",
      'ARG V=latest\nRUN npm install -g "tool@${V}"',
      'ARG V\nRUN npm install -g "tool@${V}"',
    ]) {
      assert.equal(unpinnedInstalls(run).length, 1, run);
    }
  });

  it("flags a plugin install that checks no commit sha", () => {
    assert.equal(unpinnedInstalls("RUN claude plugin install x@y -y").length, 1);
  });

  it("flags a download with no checksum", () => {
    assert.equal(unpinnedInstalls("RUN curl -fsSL https://x -o k").length, 1);
  });
});
