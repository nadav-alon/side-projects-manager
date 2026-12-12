import type { TriageJudge, TriageSubject, TriageVerdict } from "../ports/index.ts";

/**
 * A judge that reads nothing: it answers each ticket with the verdict a test
 * gave for its number, or a fork, and keeps every subject it was asked about
 * so a test can assert who was judged.
 */
export class FakeTriageJudge implements TriageJudge {
  /** Every subject judged, in order. */
  readonly judged: TriageSubject[] = [];

  readonly #verdicts = new Map<number, TriageVerdict>();
  readonly #failing = new Set<number>();

  /** Has the judge answer `verdict` for the ticket numbered `number`. */
  answers(number: number, verdict: TriageVerdict): void {
    this.#verdicts.set(number, verdict);
  }

  /** Has the judge fail on the ticket numbered `number`. */
  failsOn(number: number): void {
    this.#failing.add(number);
  }

  async judge(subject: TriageSubject): Promise<TriageVerdict> {
    this.judged.push(subject);
    if (this.#failing.has(subject.ticket.number)) {
      throw new Error(`The judge failed on #${subject.ticket.number}.`);
    }
    return this.#verdicts.get(subject.ticket.number) ?? { kind: "fork" };
  }
}
