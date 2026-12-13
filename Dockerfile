# The sandbox image every run happens in (see CONTEXT.md: Sandbox, Harness).
# The harness — the mattpocock-skills plugin the engineering skills ship as —
# is installed here, at build time, so a run never reinstalls it. Installing
# a plugin is a git clone plus a local file write with no Anthropic call in
# it, so the build needs no credential; only running the built image does,
# via the CLAUDE_CODE_OAUTH_TOKEN environment variable at `docker run` time.
# Everything below is pinned to an exact version, revision or digest, so a
# run's toolchain changes only through a reviewed change. A test fails on an
# unpinned install (src/adapters/sandbox-pins.test.ts); docs/sandbox-pins.md
# says how to bump a pin.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# git and gh: the skills the harness ships shell out to both for every
# tracker and branch operation (docs/agents/issue-tracker.md). git doubles
# as how the plugin install below clones the marketplace. jq: the workflow
# scripts under `.github/workflows/scripts/` shell out to it, and `npm test`
# runs them for real here.
#
# jq and its library are pinned together, and to the security archive's release:
# the jq package depends on exactly its own libjq1, and apt refuses (held broken
# packages) when the library it would pick is a different build.
#
# The gh apt keyring is checked against a recorded sha256, and gh itself is
# held at an exact version: that repository keeps only its latest release, so
# the pin goes stale when gh releases and the build fails until it is bumped.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git=1:2.39.5-0+deb12u3 \
      curl=7.88.1-10+deb12u15 \
      ca-certificates=20250419~deb12u2 \
      jq=1.6-2.1+deb12u3 \
      libjq1=1.6-2.1+deb12u3 \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "6084d5d7bd8e288441e0e94fc6275570895da18e6751f70f057485dc2d1a811b  /usr/share/keyrings/githubcli-archive-keyring.gpg" | sha256sum -c - \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh=2.107.0 \
    && rm -rf /var/lib/apt/lists/*

# A Java 21 runtime: the Firebase emulators are Java programs, and a project
# whose security rules are tested against the Firestore emulator can only run
# those tests where Java is. Without it the agent writes rules tests it cannot
# run, and CI is the first place they ever execute. Copied from the Temurin
# image because firebase-tools refuses anything before 21 and this base's
# Debian release packages only 17.
COPY --from=eclipse-temurin:21-jre@sha256:29a28010cbba870b62ada5c495c258393aef8476c9ba886059de4901024bbd6b /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk
ENV PATH="${JAVA_HOME}/bin:${PATH}"

# The CLI version is a build argument whose default is the pin, so the layer's
# cache key carries it and a bump rebuilds the layer.
ARG CLAUDE_CODE_VERSION=2.1.346
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && npm cache clean --force

# A browser the agent can drive: Chromium with its system libraries, and the
# Playwright MCP server that speaks to it. It lives in this one shared image
# rather than a second one because this image is the base every run's image is
# layered on (one to build, verify and keep in step with the checkout), and
# only a run that enables the server (`ux-review`, `design-review`) ever
# starts the browser — for every other run it is dead weight on disk, never a
# process.
#
# Version is a build argument for the reason CLAUDE_CODE_VERSION's is. Its
# dependencies, `playwright` and `playwright-core`, are exact in its own
# manifest, so the browser revision below follows from this one pin. Installed
# as root because `--with-deps` runs apt; the browser goes to a fixed,
# world-readable PLAYWRIGHT_BROWSERS_PATH rather than the installer's per-user
# cache, since the uid that launches it is the developer's and need not be the
# one that installed it. The installer is the one the MCP package itself
# depends on, so the browser revision downloaded is the one the server will
# ask for. The server's default browser is Google Chrome, which this image does
# not carry, so PLAYWRIGHT_MCP_BROWSER points it at the Chromium that is
# installed.
#
# `--with-deps` apt-installs Chromium's system libraries, and the installer
# takes no version for them, so they follow the base image's Debian mirror: the
# one recorded exception in docs/sandbox-pins.md.
ARG PLAYWRIGHT_MCP_VERSION=0.0.87
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ENV PLAYWRIGHT_MCP_BROWSER=chromium
RUN npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
    && cd "$(npm root -g)/@playwright/mcp" \
    && ./node_modules/.bin/playwright install --with-deps chromium \
    && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*

# Everything from here down belongs to a non-root user, and the harness with
# it. Two reasons, and either alone would be enough:
#
#   - The CLI refuses `--permission-mode bypassPermissions` under root or sudo,
#     so an unattended run as uid 0 exits before it makes a single call — and
#     says so as plain text rather than the JSON envelope the manager parses,
#     which reads downstream as an agent that spent nothing and gave up.
#   - Everything the agent writes goes through a bind mount into the
#     developer's own filesystem, and files it leaves owned by root need sudo
#     to delete.
#
# `node`, uid 1000, is the user node:22-slim already ships. The harness has to
# be installed *as* that user rather than moved to it afterwards: root's home
# is mode 0700, so a harness installed into /root is unreadable by anyone else
# — an image that looks built and runs with no plugin, no skills and no model
# pin, which fails as a run that reads its ticket and does nothing.
#
# HOME declared explicitly because the manager pins the container's user to the
# developer's own uid (`dockerCommand`), and docker hands a uid it cannot find
# in /etc/passwd a home of `/`. Fixed here, the harness is where the CLI looks
# whatever uid runs it.
ENV HOME=/home/node
USER node

# Sonnet, pinned explicitly rather than left to the default: the mechanical
# half of the work stays on the cheap model (docs/specs/morning-loop.md).
# Written before the plugin install below, which merges its own keys
# (extraKnownMarketplaces, enabledPlugins) into this same file — writing it
# after would truncate those keys back out.
RUN mkdir -p "$HOME/.claude" && printf '{"model":"sonnet"}\n' > "$HOME/.claude/settings.json"

# Declared in the image rather than only passed to the install below, so the
# CI check reads which plugin to assert about off the image itself
# (scripts/verify-harness.ts) instead of restating the id and going stale.
ENV HARNESS_PLUGIN=mattpocock-skills@claude-plugins-official

# `install` enables the plugin as a side effect; a separate `enable` call
# fails the build with "already enabled".
#
# The marketplace itself cannot be pinned: the CLI refuses a commit for the
# reserved `claude-plugins-official` name, which follows its default branch. The
# marketplace's entry for the plugin names a commit, though, so the build
# installs, then fails unless the commit installed is HARNESS_PLUGIN_SHA. A
# marketplace that moves the plugin therefore breaks the build rather than
# changing the harness.
ARG HARNESS_PLUGIN_SHA=49dd158d1076134a641b33efb035946536778336
RUN claude plugin marketplace add anthropics/claude-plugins-official \
    && claude plugin install "$HARNESS_PLUGIN" -y \
    && test "$(jq -r --arg id "$HARNESS_PLUGIN" '.plugins[$id][0].gitCommitSha' "$HOME/.claude/plugins/installed_plugins.json")" = "${HARNESS_PLUGIN_SHA}"

# The skill for a run that applies a pull request's review. It is invoked as
# `/apply-pr-review <pull request url>` rather than discovered by the model
# (the skill's own `disable-model-invocation: true`), so it only has to be
# present on disk, not enabled like the plugin above. Copied here rather than
# left for a project clone to carry one: the clone mounted at /repo is the
# *target* project being reviewed, which has no reason to ship a skill about
# this manager's own workflow. The CLI's personal-skill directory is where it lands instead, so
# it is found whichever project is mounted — scripts/verify-harness.ts asserts
# the file survived the build.
COPY --chown=node:node .claude/skills/apply-pr-review/SKILL.md $HOME/.claude/skills/apply-pr-review/SKILL.md

# The skill for a run that rebases a pull request's branch onto its base. Same
# reasoning as apply-pr-review just above.
COPY --chown=node:node .claude/skills/rebase-pr/SKILL.md $HOME/.claude/skills/rebase-pr/SKILL.md

# The skill for a run that reviews how a project's app feels in a browser. Same
# reasoning as apply-pr-review above.
COPY --chown=node:node .claude/skills/ux-review/SKILL.md $HOME/.claude/skills/ux-review/SKILL.md

# The skill for a run that judges a project's visual design against Material 3
# in a browser. Same reasoning as apply-pr-review above.
COPY --chown=node:node .claude/skills/design-review/SKILL.md $HOME/.claude/skills/design-review/SKILL.md

# A run's whole product is commits, and git refuses to make one without an
# identity. Set in the image rather than per run, so every run's commits are
# attributable to the manager rather than to whoever built the image.
#
# Kept in step with SANDBOX_GIT_IDENTITY in src/adapters/container-sandbox.ts,
# which the sandbox's own salvage commits use — the two cannot share one
# constant across a Dockerfile and TypeScript, so change one and change the
# other.
#
# safe.directory: the clone arrives as a bind mount owned by whoever owns it on
# the host, which need not be the user in here — the manager's pin makes the
# two match, but a run without one (a host that reports no uid, or a bare
# `docker run`) lands on somebody else's repository as far as git is concerned,
# and git refuses to touch it.
RUN git config --global user.name "side-projects-manager" \
    && git config --global user.email "manager@side-projects.invalid" \
    && git config --global --add safe.directory /repo

# A project may depend on another GitHub repo through npm's `github:` shorthand,
# which npm writes into package-lock.json as a `git+ssh://git@github.com/...`
# URL. The image carries no SSH key, so `npm ci` would hang on that fetch even
# for a public repo. Both SSH spellings are rewritten to HTTPS instead. In the
# system config rather than the user's, so it holds for whatever uid and HOME
# a run starts with. Public repos only: HTTPS carries no credential.
# scripts/verify-harness.ts asserts both spellings rewrite.
USER root
RUN git config --system url."https://github.com/".insteadOf ssh://git@github.com/ \
    && git config --system --add url."https://github.com/".insteadOf git@github.com:
USER node

# The harness is installed by uid 1000 but read — and written: the CLI keeps
# its own state alongside it — by whichever uid the manager pins, which is the
# developer's and need not be 1000. So the home holding it is opened to any
# uid, which is what makes the pin above safe to vary. Done as `node`, who owns
# all of it; the alternative, leaving it at 0700 like /root, is the failure the
# comment above the USER line describes.
#
# Reading it would survive this line being dropped — the harness is 0755 either
# way — so what asserts it is `npm run sandbox:verify:pinned`, which runs the
# check as a uid the image has never heard of and writes as it.
RUN chmod -R a+rwX "$HOME"

# A run whose API response goes quiet mid-stream is otherwise unbounded: the
# CLI's own mid-stream byte watchdog can end it, but whether that watchdog is
# on by default is the remote flag `tengu_stream_watchdog_default_on` — not
# ours to leave a three-hour hang to. Pinned on here so it fires whatever that
# flag says. The idle window is pinned to the CLI's own first-party default
# (180000ms, i.e. 180s) rather than a homemade number, so this pin changes a
# run's behaviour only where the remote flag would have moved it anyway.
# scripts/verify-harness.ts asserts both reach a container started from this
# image, the same way it asserts everything else the build put there.
ENV CLAUDE_ENABLE_BYTE_WATCHDOG=1
ENV CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=180000

# ENTRYPOINT rather than CMD: `docker run <image> -p "…" …` reads as invoking
# claude directly, matching how it's invoked outside a container. No ENV for
# CLAUDE_CODE_OAUTH_TOKEN here — `claude` itself reads it from the environment
# at startup (see the credential comment at the top of this file); declaring
# it, even with an empty default, trips Docker's secrets-in-ENV lint.
WORKDIR /repo
ENTRYPOINT ["claude"]
