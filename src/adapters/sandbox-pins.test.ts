import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { CHECKOUT_ROOT } from "./sandbox-image.ts";
import { unpinnedInstalls } from "./sandbox-pins.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const SHA = "b".repeat(40);

describe("unpinnedInstalls", () => {
  it("finds nothing unpinned in this repo's Dockerfile but the recorded exception", async () => {
    const dockerfile = await readFile(path.join(CHECKOUT_ROOT, "Dockerfile"), "utf8");
    // The one recorded exception (docs/sandbox-pins.md): Playwright's installer
    // takes no version for the system libraries it apt-installs.
    const findings = unpinnedInstalls(dockerfile);
    assert.equal(findings.length, 1, findings.join("\n"));
    assert.match(findings[0] ?? "", /playwright install --with-deps chromium: --with-deps/);
  });

  it("accepts a fully pinned image", () => {
    const dockerfile = [
      `FROM node:22-slim@${DIGEST} AS base`,
      "ARG TOOL_VERSION=1.2.3",
      "RUN apt-get update && apt-get install -y --no-install-recommends \\",
      "      git=1:2.39.5 \\",
      "    && npm install -g \"@scope/tool@${TOOL_VERSION}\" other@4.5.6",
      `COPY --from=temurin@${DIGEST} /a /a`,
      `RUN claude plugin install x@y && test "$(jq -r .a ~/installed_plugins.json)" = "${SHA}"`,
      `RUN curl -o k https://x && echo "${"c".repeat(64)}  k" | sha256sum -c -`,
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

  it("flags a plugin install, or a marketplace add, that checks no commit sha", () => {
    assert.equal(unpinnedInstalls("RUN claude plugin install x@y -y").length, 1);
    assert.equal(unpinnedInstalls("RUN claude plugin marketplace add a/b").length, 1);
  });

  it("flags a plugin install whose sha check is not on the installed commit", () => {
    assert.equal(unpinnedInstalls(`RUN claude plugin install x@y && echo ${SHA}`).length, 1);
    assert.equal(
      unpinnedInstalls(`RUN claude plugin install x@y && test "$(jq -r .a ~/installed_plugins.json)" = "${SHA}" && claude plugin marketplace add a/b`).length,
      1,
    );
  });

  it("flags a download with no checksum", () => {
    assert.equal(unpinnedInstalls("RUN curl -fsSL https://x -o k").length, 1);
  });

  it("flags a download whose checksum is for another file", () => {
    const sum = "c".repeat(64);
    const run = `RUN curl -o k https://x && curl -o j https://y && echo "${sum}  k" | sha256sum -c -`;
    assert.equal(unpinnedInstalls(run).length, 1);
  });

  it("flags installs hidden behind a prefix, a pipe or a different installer", () => {
    for (const run of [
      "RUN DEBIAN_FRONTEND=noninteractive apt-get install -y foo",
      "RUN sudo apt-get install foo",
      "RUN echo x | apt-get install foo",
      "RUN apt install foo",
      "RUN pip install foo",
      "RUN pipx install foo",
      "RUN yarn add foo",
      "RUN pnpm add foo",
      "RUN npx foo",
      "RUN go install example.com/foo@latest",
      "RUN cargo install foo",
      "RUN gem install foo",
      "RUN git clone https://example.com/foo",
      "ADD https://example.com/foo /foo",
      "RUN npm add foo",
      'RUN sh -c "apt-get install foo"',
      "RUN <<EOF\napt-get install foo\nEOF",
      "RUN playwright install --with-deps chromium",
    ]) {
      assert.ok(unpinnedInstalls(run).length >= 1, run);
    }
  });

  it("does not report a numeric stage index or an option's value", () => {
    assert.deepEqual(unpinnedInstalls("COPY --from=0 /a /a"), []);
    assert.deepEqual(unpinnedInstalls("RUN npm install --registry https://r.example pkg@1.2.3"), []);
  });
});
