/**
 * Finds what a Dockerfile installs without pinning it, so the sandbox image's
 * toolchain changes only through a reviewed change (docs/sandbox-pins.md).
 * Each finding is one line naming the instruction and what floats in it.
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
        const as = rest.findIndex((word) => word.toUpperCase() === "AS");
        if (as >= 0 && rest[as + 1] !== undefined) {
          stages.add(rest[as + 1] as string);
        }
        break;
      }
      case "COPY": {
        const from = rest.find((word) => word.startsWith("--from="))?.slice("--from=".length);
        if (from !== undefined && !stages.has(from) && !isDigestPinned(expand(from, args))) {
          findings.push(`${instruction}: copied image not pinned by digest`);
        }
        break;
      }
      case "RUN": {
        const script = expand(rest.join(" "), args);
        for (const command of script.split(/&&|;|\|\|/)) {
          findings.push(...unpinnedInCommand(command.trim()));
        }
        if (/\bclaude plugin install\b/.test(script) && !/\b[0-9a-f]{40}\b/.test(script)) {
          findings.push(`${script}: plugin install does not check a full commit sha`);
        }
        if (/(^|[\s&;|])(curl|wget)\s/.test(script) && !/\bsha256sum -c\b/.test(script)) {
          findings.push(`${script}: a download is not checked against a sha256`);
        }
        break;
      }
    }
  }
  return findings;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;

function isDigestPinned(image: string): boolean {
  return DIGEST.test(image);
}

function unpinnedInCommand(command: string): string[] {
  const words = command.split(/\s+/).map(unquote);
  const found: string[] = [];

  const aptAt = words.indexOf("install");
  if (words[0] === "apt-get" && aptAt >= 0) {
    for (const word of words.slice(aptAt + 1)) {
      if (!word.startsWith("-") && !word.includes("=")) {
        found.push(`${command}: apt package ${word} has no =version`);
      }
    }
  }

  if (words[0] === "npm" && (words[1] === "install" || words[1] === "i")) {
    for (const word of words.slice(2)) {
      if (word.startsWith("-")) {
        continue;
      }
      const version = word.slice(word.lastIndexOf("@") + 1);
      if (word.lastIndexOf("@") <= 0 || !EXACT_VERSION.test(version)) {
        found.push(`${command}: npm package ${word} is not at an exact version`);
      }
    }
  }

  return found;
}

/** `RUN` instructions with continuations joined and comments dropped. */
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
