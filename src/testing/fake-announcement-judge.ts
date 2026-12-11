import type { Announcement, AnnouncementJudge, AnnouncementSubject } from "../ports/index.ts";

/**
 * A judge that reads nothing: it answers each ticket with what a test gave
 * for its number, or no announcement, and keeps every subject it was asked
 * about so a test can assert who was judged.
 */
export class FakeAnnouncementJudge implements AnnouncementJudge {
  /** Every subject judged, in order. */
  readonly judged: AnnouncementSubject[] = [];

  readonly #written = new Map<number, Announcement>();
  readonly #failing = new Set<number>();

  /** Has the judge write `text` for the ticket numbered `number`. */
  writes(number: number, text: Announcement): void {
    this.#written.set(number, text);
  }

  /** Has the judge fail on the ticket numbered `number`. */
  failsOn(number: number): void {
    this.#failing.add(number);
  }

  async judge(subject: AnnouncementSubject): Promise<Announcement | undefined> {
    this.judged.push(subject);
    if (this.#failing.has(subject.ticket.number)) {
      throw new Error(`The judge failed on #${subject.ticket.number}.`);
    }
    return this.#written.get(subject.ticket.number);
  }
}
