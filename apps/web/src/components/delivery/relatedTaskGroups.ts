import type { TaskView } from "@t3tools/client-runtime/delivery/delivery";
import type { BoardTask } from "./BoardTaskContext";

/** A parent, parts or QA follow-ups: the board tasks a task's lineage shows beside its agents. */
export const taskHasRelatedTasks = (task: Pick<TaskView, "parent" | "followUps" | "card">) =>
  Boolean(task.parent) || task.card.parts.length > 0 || task.followUps.length > 0;

/** Related tasks, or the conversation the task was made from: what the lineage adds for a task. */
export const taskHasRelatedWork = (
  task: Pick<TaskView, "parent" | "followUps" | "card" | "source">,
) => taskHasRelatedTasks(task) || task.source !== null;

/** Whether a board task adds anything to its thread's lineage: `TaskLineage` renders nothing otherwise. */
export const taskHasLineage = (board: BoardTask | null): board is BoardTask & { task: TaskView } =>
  board?.task != null && (board.seats.rows.length > 0 || taskHasRelatedWork(board.task));

/** A board conversation can file more work. Its existing task links take precedence. */
export function additionalFiledTasks<T extends { readonly id: string }>(
  tasks: ReadonlyArray<T>,
  current: Pick<TaskView, "id" | "parent" | "card" | "followUps"> | null | undefined,
) {
  if (!current || tasks.length === 0) return tasks;
  const represented = new Set([
    current.id,
    current.parent?.id,
    ...current.card.parts.map((row) => row.id),
    ...current.followUps.map((row) => row.id),
  ]);
  return tasks.filter((row) => !represented.has(row.id));
}
