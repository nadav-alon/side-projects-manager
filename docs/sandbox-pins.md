# Bumping a sandbox image pin

The [`Dockerfile`](../Dockerfile) installs nothing from a floating version, tag or default branch,
so a run's toolchain changes only through a reviewed change.
`src/adapters/sandbox-pins.test.ts` fails when an install is added unpinned, and fails closed on an
installer it has no rule for (another package manager, `git clone`, a remote `ADD`, a heredoc).

| Pin | Where | Find the new value |
| --- | --- | --- |
| Base images (`node`, `eclipse-temurin`) | `@sha256:` on each `FROM` / `COPY --from` | The `Docker-Content-Digest` header of `GET /v2/library/<image>/manifests/<tag>` on `registry-1.docker.io`, or `docker buildx imagetools inspect <image>:<tag>` |
| Claude Code CLI | `ARG CLAUDE_CODE_VERSION` | `npm view @anthropic-ai/claude-code version` |
| Playwright MCP | `ARG PLAYWRIGHT_MCP_VERSION` | `npm view @playwright/mcp version`; its browser follows from it |
| Harness plugin | `ARG HARNESS_PLUGIN_SHA` | `installed_plugins.json`'s `gitCommitSha` after `claude plugin install mattpocock-skills@claude-plugins-official` |
| `git`, `curl`, `ca-certificates`, `jq`, `libjq1` | `=version` on the `apt-get install` | The `Version:` in the Debian release's `Packages` index (`apt-cache policy <package>` in the base image) |
| `gh` and its keyring | `gh=` version, and the keyring's sha256 | `https://cli.github.com/packages/dists/stable/main/binary-amd64/Packages` (it lists only the latest release); `curl -fsSL <keyring url> \| sha256sum` |

To bump one: change the value, run `npm run sandbox:build && npm run sandbox:verify`, and review the
diff like any other. The Dockerfile's text is part of the image's inputs digest, so the next morning
warns until the image is rebuilt.

The build fails, rather than drifting, when the plugin marketplace now lists a different commit for
the harness plugin (the marketplace itself cannot be pinned), when an apt mirror no longer carries a
pinned version, and when `gh` releases. Each is fixed by bumping the pin as above.

## The one exception

`playwright install --with-deps chromium` apt-installs Chromium's system libraries, and the
installer takes no version for them, so that layer still follows the base image's Debian mirror.
The test reports it as a finding and `sandbox-pins.test.ts` records it as the one it expects: a
second `--with-deps` install, or any other finding, fails the test.
