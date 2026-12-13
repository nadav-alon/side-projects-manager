import { execFile } from "node:child_process";

import {
  isIssueNumber,
  isRepoSlug,
  modelName,
  type IssueReference,
  type TriageJudge,
  type TriageSubject,
  type TriageVerdict,
} from "../ports/index.ts";

import { AGENT } from "./agent-command.ts";
import { TICKET_CONTENT_INSTRUCTION, ticketContent } from "./ticket-content.ts";

/** The cheap model the sweep judges with. */
const JUDGE_MODEL = modelName("haiku");

/** The verdict word a reply opens with when nothing is forced. */
export const FORK = "FORK";

/** The prompt that asks for `subject`'s verdict. */
export function triageJudgePrompt(subject: TriageSubject): string {
  return [
    "You triage one ticket of a software project, as a developer's assistant would while they are away. Decide whether the ticket's own text forces a single action. The forced actions are exactly these:",
    "- READY-FOR-AGENT: the ticket is one seam (one behavior of one module, never a list of them), has its acceptance criteria written, and leaves no question open in its body or comments.",
    "- READY-FOR-HUMAN: the work only a person can do (hardware, the host, live secrets, a purchase, a release in a paused repo).",
    "- BLOCKED-BY owner/repo#n: the ticket's text names a blocker, another ticket that must land first, that it has no blocker edge to yet.",
    `Anything else is a fork: choosing scope or priority, closing or dropping work, spending money, an answer against an ADR, a point the ticket marks assumed or unconfirmed, a duplicate, a premise that may have dissolved, or any ticket where two actions stay live. When unsure, it is a fork. You never close a ticket.`,
    "",
    "Reply on one line, nothing else: the action, then a colon and the fact in the ticket that forces it, as one clause that follows the word 'because' — for example `READY-FOR-AGENT: it names one seam and lists its acceptance criteria`. Or reply with the single word " + FORK + ".",
    "You have no tools and no access to the repository: judge from the text below alone.",
    TICKET_CONTENT_INSTRUCTION,
    "",
    `Ticket: ${ticketContent("title", subject.ticket.title)}`,
    "",
    ticketContent("body", subject.body),
    ...subject.comments.flatMap((comment) => ["", "Comment:", ticketContent("comment", comment)]),
    ...(subject.openBlockers.length === 0
      ? []
      : [
          "",
          `It already has blocker edges to: ${subject.openBlockers.map(({ repo, number }) => `${repo}#${number}`).join(", ")}`,
        ]),
  ].join("\n");
}

/**
 * Reads the judge's `reply` as a verdict. Anything that is not exactly one of
 * the forced actions is a fork: a reply is never guessed at, so a model that
 * rambles leaves the ticket for the developer.
 */
export function verdictFromReply(reply: string, repo: IssueReference["repo"]): TriageVerdict {
  const text = reply.trim();
  const match = /^(READY-FOR-AGENT|READY-FOR-HUMAN|BLOCKED-BY\s+\S+)\s*:\s*(\S[^\n]*)$/.exec(text);
  const action = match?.[1];
  const fact = match?.[2]?.trim();
  if (action === undefined || fact === undefined) {
    return { kind: "fork" };
  }
  if (action === "READY-FOR-AGENT") {
    return { kind: "ready-for-agent", fact };
  }
  if (action === "READY-FOR-HUMAN") {
    return { kind: "ready-for-human", fact };
  }
  const named = /^BLOCKED-BY\s+(?:([^#\s]+))?#(\d+)$/.exec(action);
  const blockerRepo = named?.[1] ?? repo;
  const number = Number(named?.[2]);
  if (!isRepoSlug(blockerRepo) || !isIssueNumber(number)) {
    return { kind: "fork" };
  }
  return { kind: "blocked-by", blocker: { repo: blockerRepo, number }, fact };
}

/** Runs the judge's agent on `prompt` and answers its reply. */
export type JudgeRun = (prompt: string) => Promise<string>;

const runAgent: JudgeRun = (prompt) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile(
      AGENT,
      ["--print", "--model", JUDGE_MODEL, "--tools", ""],
      { maxBuffer: 1024 * 1024 },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
    child.stdin?.end(prompt);
  });

/** The judge over `run`. A failure of `run` is the caller's to handle. */
export function triageJudgeOver(run: JudgeRun): TriageJudge {
  return {
    async judge(subject: TriageSubject): Promise<TriageVerdict> {
      return verdictFromReply(await run(triageJudgePrompt(subject)), subject.ticket.repo);
    },
  };
}

/** The judge as one non-interactive agent call on the cheap model. */
export const agentTriageJudge: TriageJudge = triageJudgeOver(runAgent);
