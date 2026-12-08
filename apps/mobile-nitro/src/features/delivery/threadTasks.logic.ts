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

type QuestionRecord = Pick<TaskView, "id" | "timeline" | "questions" | "state">;

/**
 * web's useThreadTaskQuestionSummary count: a task whose record is read counts its open questions
 * not cleared, so a cleared key whose question was answered elsewhere no longer takes one away.
 * A task not read yet counts what the list says.
 */
export function waitingQuestionCount(
  environmentId: string,
  cards: ReadonlyArray<Pick<DeliveryCard, "id" | "questions">>,
  records: ReadonlyMap<string, QuestionRecord>,
  cleared: ReadonlySet<string>,
): number {
  let count = 0;
  for (const card of cards) {
    const record = records.get(card.id);
    count +=
      record === undefined ? card.questions : panelQuestions(environmentId, record, cleared).length;
  }
  return count;
}

/** The cleared keys still worth keeping: any on a task not read here, or a question still open. */
export function prunedClearedQuestions(
  environmentId: string,
  records: ReadonlyMap<string, QuestionRecord>,
  cleared: ReadonlySet<string>,
): ReadonlySet<string> {
  const open = new Set<string>();
  for (const record of records.values())
    for (const row of shownQuestions(record))
      open.add(threadQuestionKey(environmentId, record.id, row.question.seq ?? 0));
  const kept = new Set<string>();
  for (const key of cleared) {
    const [environment, taskId] = JSON.parse(key) as [string, string, number];
    if (environment !== environmentId || !records.has(taskId) || open.has(key)) kept.add(key);
  }
  return kept;
}

type ListedVersion = Pick<
  DeliveryCard,
  "id" | "updated" | "questions" | "unanswered" | "state" | "revision" | "run"
>;

/**
 * web's summary effect: the asking tasks whose records are read again because the polled list
 * says they changed since its last reading. A task seen for the first time is read fresh anyway.
 */
export function questionRecordsToRefresh(
  previous: ReadonlyMap<string, string>,
  cards: ReadonlyArray<ListedVersion>,
): { readonly versions: ReadonlyMap<string, string>; readonly refresh: ReadonlyArray<string> } {
  const versions = new Map<string, string>();
  const refresh: string[] = [];
  for (const card of cards) {
    const version = JSON.stringify([
      card.updated,
      card.questions,
      card.unanswered,
      card.state,
      card.revision,
      card.run?.state ?? null,
    ]);
    const before = previous.get(card.id);
    if (card.questions > 0 && before !== undefined && before !== version) refresh.push(card.id);
    versions.set(card.id, version);
  }
  return { versions, refresh };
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
