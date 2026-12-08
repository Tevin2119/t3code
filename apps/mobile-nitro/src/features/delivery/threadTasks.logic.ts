import { boardLaneOf, boardLaneTitle } from "@t3tools/client-runtime/delivery/board-lanes";
import type { DeliveryCard, TaskView } from "@t3tools/client-runtime/delivery/delivery";
import { threadQuestionKey } from "@t3tools/client-runtime/delivery/thread-tasks";
import { msg, part, plural } from "gt-i18n";
import type { MessageResolver } from "../../i18n/messages.ts";
import { shownQuestions } from "./taskActions.logic.ts";

/** web's taskStandsIn: where a task stands, in a word or two for a narrow row. */
export function threadTaskTag(lane: string, m: MessageResolver): string {
  switch (lane) {
    case "needs-decision":
      return m(msg("Needs you"));
    case "human-review":
      return m(msg({ context: "a task waiting for a person to sign it off" })`Sign-off`);
    case "child-work":
      return m(msg("Child work"));
    case "paused":
      return m(msg({ context: "a paused task" })`Paused`);
    case "approved":
      return m(msg({ context: "an approved task" })`Approved`);
    case "pull-request":
      return m(msg({ context: "a task whose pull request is open" })`PR open`);
    default:
      return boardLaneTitle(boardLaneOf(lane), m, lane || m(msg({ context: "noun" })`Task`));
  }
}

/** The questions the panel shows on a task: those that still need the person and weren't cleared. */
export const panelQuestions = (
  environmentId: string,
  task: Pick<TaskView, "id" | "timeline" | "questions" | "state">,
  cleared: ReadonlySet<string>,
) =>
  shownQuestions(task).filter(
    (row) => !cleared.has(threadQuestionKey(environmentId, task.id, row.question.seq ?? 0)),
  );

/** The engine's open questions across the tasks, less those the person cleared. */
export function waitingQuestionCount(
  environmentId: string,
  cards: ReadonlyArray<Pick<DeliveryCard, "id" | "questions">>,
  cleared: ReadonlySet<string>,
): number {
  let count = 0;
  for (const card of cards) {
    const prefix = `${JSON.stringify([environmentId, card.id]).slice(0, -1)},`;
    let gone = 0;
    for (const key of cleared) if (key.startsWith(prefix)) gone += 1;
    count += Math.max(0, card.questions - gone);
  }
  return count;
}

/** The panel's one-line summary: the newest task or how many, and the questions waiting. */
export function threadTasksSummary(
  cards: ReadonlyArray<Pick<DeliveryCard, "number">>,
  waiting: number,
  m: MessageResolver,
): string {
  const first = cards[0];
  const tasks =
    cards.length === 1 && first !== undefined
      ? m(msg`Task #${{ number: first.number }}`)
      : m(
          msg`${plural({ count: cards.length }, { one: part`${{ count: cards.length }} task`, other: part`${{ count: cards.length }} tasks` })}`,
        );
  if (waiting === 0) return tasks;
  const questions = m(
    msg`${plural({ count: waiting }, { one: part`${{ count: waiting }} question`, other: part`${{ count: waiting }} questions` })}`,
  );
  return `${questions} · ${tasks}`;
}
