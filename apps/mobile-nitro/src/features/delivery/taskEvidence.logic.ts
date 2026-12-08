import { isStaleReading, type TaskView } from "@t3tools/client-runtime/delivery/delivery";
import { msg } from "gt-i18n";
import type { MessageResolver } from "../../i18n/messages.ts";
import { shortCommit } from "./deployments.logic.ts";

/**
 * web's board.stale for a task's deployments: its reading is old or its re-read fails, so what it
 * says is history, not current evidence. `now` is the minute clock.
 */
export const taskReadingStale = (input: {
  readonly error: string | null;
  readonly readAt: string | null;
  readonly now: number;
}) => input.error !== null || isStaleReading(input.readAt, input.now);

/** web's instance badge: the task on one instance of its repository. */
export function instanceWords(state: "live" | "waiting" | "absent", m: MessageResolver): string {
  switch (state) {
    case "live":
      return m(msg({ context: "a task is live on a deployment instance" })`Live`);
    case "waiting":
      return m(msg({ context: "a merged task waits for a deployment instance" })`Waiting`);
    case "absent":
      return m(msg({ context: "a task is not on a deployment instance" })`Not there`);
  }
}

/**
 * web's Evidence tab as label and value rows: the run and what it proved, the QA votes, the
 * findings, and each decision with whether it still stands. Empty when there is nothing yet.
 */
export function evidenceFacts(
  task: Pick<TaskView, "card" | "council" | "children">,
  m: MessageResolver,
): ReadonlyArray<{ readonly key: string; readonly label: string; readonly value: string }> {
  const { card } = task;
  const facts: Array<{ key: string; label: string; value: string }> = [];
  if (card.run) {
    facts.push({
      key: "run",
      label: m(msg({ context: "a delivery run" })`Run`),
      value: card.run.id,
    });
    facts.push({
      key: "state",
      label: m(msg({ context: "a delivery run's state" })`State`),
      value: m(msg`${{ state: card.run.state }} at ${{ stage: card.run.stage }}`),
    });
    const candidate = shortCommit(card.run.candidate);
    if (candidate !== null) {
      facts.push({
        key: "candidate",
        label: m(msg({ context: "the commit a run tested" })`Candidate`),
        value: candidate,
      });
    }
    if (task.council?.evidence) {
      facts.push({
        key: "evidence",
        label: m(msg({ context: "where a run's evidence is kept" })`Evidence`),
        value: task.council.evidence,
      });
    }
    if (task.children.length > 1) {
      facts.push({
        key: "runs",
        label: m(msg({ context: "a task's delivery runs" })`Runs`),
        value: m(msg`${{ count: task.children.length }} for this task`),
      });
    }
  }
  if (card.qa && card.qa.votes.length > 0) {
    facts.push({
      key: "qa",
      label: m(msg({ context: "quality assurance" })`QA`),
      value: card.qa.votes.map((vote) => `${vote.seat}: ${vote.verdict}`).join(", "),
    });
  }
  if (card.findings.all > 0) {
    facts.push({
      key: "findings",
      label: m(msg({ context: "a review's findings" })`Findings`),
      value: m(msg`${{ open: card.findings.open }} open of ${{ all: card.findings.all }}`),
    });
  }
  for (const approval of card.approvals) {
    facts.push({
      key: `decision:${approval.actor}:${approval.decision}:${String(approval.stands)}`,
      label: m(msg({ context: "a decision on a task" })`Decision`),
      value: approval.stands
        ? m(msg`${{ decision: approval.decision }} by ${{ actor: approval.actor }}, stands`)
        : m(
            msg`${{ decision: approval.decision }} by ${{ actor: approval.actor }}, no longer stands`,
          ),
    });
  }
  return facts;
}
