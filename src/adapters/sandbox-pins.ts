/**
 * Finds what a Dockerfile installs without pinning it, so the sandbox image's
 * toolchain changes only through a reviewed change (docs/sandbox-pins.md).
 * Each finding is one line naming the instruction and what floats in it.
 *
 * It fails closed: an installer it has no rule for (another package manager,
 * `git clone`, a remote `ADD`, a heredoc or `sh -c` body) is itself a finding,
 * so a new kind of install cannot pass unseen.
 */
export function unpinnedInstalls(dockerfile: string): string[] {
  const findings: string[] = [];
  const args = new Map<string, string>();
  const stages = new Set<string>();

  for (const instruction of logicalLines(dockerfile)) {
    const [keyword = "", ...rest] = instruction.split(/\s+/);
    switch (keyword.toUpperCase()) {
      case "ARG": {
        const [name = "", value] = (rest[0] ?? "").split(/=(.*)/s);
        if (value !== undefined) {
          args.set(name, unquote(value));
        }
        break;
      }
      case "FROM": {
        const image = rest.find((word) => !word.startsWith("--")) ?? "";
        if (!isDigestPinned(expand(image, args)) && !stages.has(image)) {
          findings.push(`${instruction}: base image not pinned by digest`);
        }
        const asAt = rest.findIndex((word) => word.toUpperCase() === "AS");
        const stageName = rest[asAt + 1];
        if (asAt >= 0 && stageName !== undefined) {
          stages.add(stageName);
        }
        break;
      }
      case "COPY": {
        const from = rest.find((word) => word.startsWith("--from="))?.slice("--from=".length);
        const isStageIndex = from !== undefined && /^\d+$/.test(from);
        if (from !== undefined && !isStageIndex && !stages.has(from) && !isDigestPinned(expand(from, args))) {
          findings.push(`${instruction}: copied image not pinned by digest`);
        }
        break;
      }
      case "ADD": {
        if (rest.some((word) => /^(https?:|git:|git@|ssh:)/.test(word))) {
          findings.push(`${instruction}: a remote ADD is not pinned`);
        }
        break;
      }
      case "RUN": {
        findings.push(...unpinnedInRun(expand(rest.join(" "), args)));
        break;
      }
    }
  }
  return findings;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;
/** Commands that install from somewhere the checker has no pinning rule for. */
const UNRULED_INSTALLERS = new Set([
  "pip", "pip3", "pipx", "uv", "yarn", "pnpm", "bun", "npx", "cargo", "gem",
  "apk", "yum", "dnf", "brew", "dpkg", "snap",
]);
const NPM_OPTIONS_WITH_VALUE = new Set(["--registry", "--prefix", "--cache", "--userconfig", "--loglevel", "-C"]);

function isDigestPinned(image: string): boolean {
  return DIGEST.test(image);
}

function unpinnedInRun(script: string): string[] {
  if (/<<-?\s*["']?\w/.test(script)) {
    return [`${script}: a heredoc body is not checked`];
  }
  const findings: string[] = [];
  const commands = script.split(/&&|;|\|\|/).map((command) => command.trim());
  const downloads: { command: string; file: string | undefined; at: number }[] = [];
  const verifiedFiles: { file: string; at: number }[] = [];
  const pluginInstalls: { command: string; at: number }[] = [];
  const shaAssertions: number[] = [];

  commands.forEach((command, at) => {
    const checked = /^echo\s+"?[0-9a-f]{64}\s+(\S+?)"?\s*\|\s*sha256sum\s+-c\b/.exec(command);
    if (checked?.[1] !== undefined) {
      verifiedFiles.push({ file: unquote(checked[1]), at });
    }
    if (/^test\s.*installed_plugins\.json.*\s=\s"?[0-9a-f]{40}"?$/.test(command)) {
      shaAssertions.push(at);
    }
    for (const stage of command.split("|")) {
      const words = commandWords(stage);
      const download = downloadOf(words);
      if (download !== undefined) {
        downloads.push({ command: stage.trim(), file: download.file, at });
      }
      if (words[0] === "claude" && words[1] === "plugin" && (words[2] === "install" || (words[2] === "marketplace" && words[3] === "add"))) {
        pluginInstalls.push({ command: stage.trim(), at });
      }
      findings.push(...unpinnedInCommand(stage.trim(), words));
    }
  });

  for (const { command, file, at } of downloads) {
    if (file === undefined || !verifiedFiles.some((v) => v.file === file && v.at > at)) {
      findings.push(`${command}: a download is not checked against a sha256`);
    }
  }
  for (const { command, at } of pluginInstalls) {
    if (!shaAssertions.some((assertion) => assertion > at)) {
      findings.push(`${command}: not followed by a check of the installed commit against a full sha`);
    }
  }
  return findings;
}

/** A command's words with leading env assignments, `sudo` and `env` dropped. */
function commandWords(command: string): string[] {
  const words = command.split(/\s+/).filter((word) => word !== "").map(unquote);
  while (words[0] !== undefined && (/^\w+=/.test(words[0]) || words[0] === "sudo" || words[0] === "env")) {
    words.shift();
  }
  return words;
}

function downloadOf(words: string[]): { file: string | undefined } | undefined {
  if (words[0] !== "curl" && words[0] !== "wget") {
    return undefined;
  }
  const flagAt = words.findIndex((word) => word === "-o" || word === "-O" || word === "--output" || word === "--output-document");
  return { file: flagAt >= 0 ? words[flagAt + 1] : undefined };
}

function unpinnedInCommand(command: string, words: string[]): string[] {
  const found: string[] = [];
  const program = words[0] ?? "";

  if ((program === "apt-get" || program === "apt") && words.includes("install")) {
    for (const word of words.slice(words.indexOf("install") + 1)) {
      if (!word.startsWith("-") && !word.includes("=")) {
        found.push(`${command}: apt package ${word} has no =version`);
      }
    }
  } else if (program === "npm" && ["install", "i", "add"].includes(words[1] ?? "")) {
    const operands = words.slice(2);
    for (let at = 0; at < operands.length; at += 1) {
      const word = operands[at] as string;
      if (word.startsWith("-")) {
        at += NPM_OPTIONS_WITH_VALUE.has(word) ? 1 : 0;
        continue;
      }
      const version = word.slice(word.lastIndexOf("@") + 1);
      if (word.lastIndexOf("@") <= 0 || !EXACT_VERSION.test(version)) {
        found.push(`${command}: npm package ${word} is not at an exact version`);
      }
    }
  } else if (UNRULED_INSTALLERS.has(program) || (program === "go" && words[1] === "install") || (program === "cargo" && words[1] === "install")) {
    found.push(`${command}: ${program} installs with no pinning rule`);
  } else if (program === "git" && (words[1] === "clone" || words[1] === "submodule")) {
    found.push(`${command}: git ${words[1]} follows a default branch`);
  } else if ((program === "sh" || program === "bash") && words.includes("-c")) {
    found.push(`${command}: a wrapped script is not checked`);
  } else if (words.includes("install") && words.includes("--with-deps")) {
    found.push(`${command}: --with-deps apt-installs system libraries with no version pin`);
  }

  return found;
}

/** Dockerfile instructions with continuations joined and comments dropped. */
function logicalLines(dockerfile: string): string[] {
  const lines: string[] = [];
  let current = "";
  for (const raw of dockerfile.split("\n")) {
    const line = raw.trim();
    if (current === "" && (line === "" || line.startsWith("#"))) {
      continue;
    }
    if (line.endsWith("\\")) {
      current += `${line.slice(0, -1).trim()} `;
    } else {
      lines.push(`${current}${line}`.trim());
      current = "";
    }
  }
  return lines;
}

function expand(text: string, args: Map<string, string>): string {
  return text.replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced?: string, bare?: string) => {
    return args.get(braced ?? bare ?? "") ?? whole;
  });
}

function unquote(word: string): string {
  return word.replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1");
}
