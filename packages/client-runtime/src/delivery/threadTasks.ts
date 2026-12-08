import { boardTaskIsDone } from "../boardTaskInPlay.ts";
import { queryValue } from "./deliveryBoard.ts";

/** The engine's origin for the tasks a person filed from one conversation. */
export const threadTaskOrigin = (environmentId: string, threadId: string) =>
  `thread:${environmentId}/${threadId}`;

/** Every task filed from the conversation, on any board. */
export const threadTasksPath = (environmentId: string, threadId: string) =>
  `/api/tasks?origin=${queryValue(threadTaskOrigin(environmentId, threadId))}&set=all&limit=500`;

/** The conversation's tasks, newest first. */
export const newestTasksFirst = <T extends { readonly number: number }>(
  tasks: ReadonlyArray<T>,
): ReadonlyArray<T> => [...tasks].sort((a, b) => b.number - a.number);

/** One engine question on one task, as the thread panel remembers it. */
export const threadQuestionKey = (environmentId: string, taskId: string, seq: number) =>
  JSON.stringify([environmentId, taskId, seq]);

/** A question still needs the person: it waits, its answer is not applied, or a reply is kept. */
export function questionNeedsAttention(
  row: { readonly canReply: boolean; readonly pending: boolean },
  draft:
    | { readonly text: string; readonly option: string | null; readonly uncertain: boolean }
    | undefined,
  sending = false,
) {
  return Boolean(
    row.canReply ||
    row.pending ||
    sending ||
    (draft && (draft.text.length > 0 || draft.option !== null || draft.uncertain)),
  );
}

/** Only work in play is listed, first what needs the person; finished tasks live on the board. */
export function listedThreadTasks<T extends { lane: string; state: string }>(
  tasks: ReadonlyArray<T>,
  needsAttention: (task: T) => boolean,
) {
  return tasks
    .filter((task) => !boardTaskIsDone(task) || needsAttention(task))
    .sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)));
}
