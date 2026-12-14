import { execFile } from "node:child_process";

import {
  isAnnouncement,
  modelName,
  type Announcement,
  type AnnouncementJudge,
  type AnnouncementSubject,
} from "../ports/index.ts";

import { AGENT } from "./agent-command.ts";
import { TICKET_CONTENT_INSTRUCTION, ticketContent } from "./ticket-content.ts";

/** The cheap model the sweep judges with. */
const JUDGE_MODEL = modelName("haiku");

/** What the judge answers, alone on its reply, when a user would not notice the change. */
export const NO_ANNOUNCEMENT = "NONE";

/** The prompt that asks for `subject`'s announcement. */
export function announcementJudgePrompt(subject: AnnouncementSubject): string {
  const supertask = subject.ticket.supertask === true;
  return [
    "Write the announcement for a change that has landed in a project: one or two lines saying what changed for the project's user and why it matters, in their terms, with no ticket narration.",
    supertask
      ? "This ticket is a supertask, which always gets an announcement: describe the change from the supertask's own title and body below."
      : `Reply with the single word ${NO_ANNOUNCEMENT} instead when a user of the project would not notice the change (refactors, harness work, tests).`,
    "Reply with the announcement text alone, no preamble, no commentary and no markup, in at most two lines.",
    "You have no tools and no access to the repository, its issues or its releases: write from the text below alone, and never ask for access, approval or more information.",
    TICKET_CONTENT_INSTRUCTION,
    ...(supertask
      ? [
          "If the sub-issues are not listed below, describe the change from the supertask's own title and body.",
        ]
      : []),
    "",
    `Ticket: ${ticketContent("title", subject.ticket.title)}`,
    "",
    ticketContent("body", subject.body),
    ...(subject.pullRequestBody === undefined
      ? []
      : [
          "",
          "The pull request that closed it:",
          "",
          ticketContent("pull request body", subject.pullRequestBody),
        ]),
  ].join("\n");
}

/**
 * Reads the judge's `reply`: `undefined` for the one word {@link NO_ANNOUNCEMENT},
 * otherwise the announcement it is. Throws naming the reply when it is neither.
 */
export function announcementFromReply(reply: string): Announcement | undefined {
  const text = reply.trim();
  if (text === NO_ANNOUNCEMENT) {
    return undefined;
  }
  if (!isAnnouncement(text)) {
    throw new Error(
      `The judge's reply is not one or two lines: ${JSON.stringify(text)}`,
    );
  }
  return text;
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

/** The judge over `run`: a reply that is neither an announcement nor NONE, or is NONE for a supertask, is asked for once more with the rule restated before it fails. A failure of `run` itself is not retried. */
export function announcementJudgeOver(run: JudgeRun): AnnouncementJudge {
  return {
    async judge(
      subject: AnnouncementSubject,
    ): Promise<Announcement | undefined> {
      const supertask = subject.ticket.supertask === true;
      const read = (reply: string): Announcement | undefined => {
        const announcement = announcementFromReply(reply);
        if (announcement === undefined && supertask) {
          throw new Error("The judge wrote no announcement for a supertask.");
        }
        return announcement;
      };
      const prompt = announcementJudgePrompt(subject);
      const reply = await run(prompt);
      try {
        return read(reply);
      } catch {
        const retry = [
          prompt,
          "",
          `Your previous reply was not usable. Answer now with one or two lines of announcement${
            supertask ? "" : ` or the single word ${NO_ANNOUNCEMENT}`
          }, nothing else.`,
        ].join("\n");
        return read(await run(retry));
      }
    },
  };
}

/** The judge as one non-interactive agent call on the cheap model. */
export const agentAnnouncementJudge: AnnouncementJudge =
  announcementJudgeOver(runAgent);
