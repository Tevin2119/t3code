import type { TaskView, TimelineEntry } from "@t3tools/client-runtime/delivery/delivery";
import {
  taskQuestionRows,
  type QuestionStatus,
  type QuestionTag,
} from "@t3tools/client-runtime/delivery/task-actions";

const STATUS: Record<QuestionStatus, (task: Pick<TaskView, "state">) => string> = {
  pending: () => "Answer recorded; waiting to be applied",
  answered: () => "Answered",
  "closed-by-engine": () => "Closed by the engine; this round no longer needs an answer",
  "task-closed": (task) => `Replies unavailable: task is ${task.state}`,
  waiting: () => "Waiting for your answer",
  "waiting-auto": () => "Automatic answer waiting; you can reply instead",
  "not-waiting": () => "Not waiting for an answer",
};

// A one- or two-word label for narrow rows; `status` carries the full sentence.
const TAG: Record<QuestionTag, string> = {
  sent: "Sent",
  answered: "Answered",
  "auto-answered": "Auto-answered",
  closed: "Closed",
  "needs-you": "Needs you",
  settled: "Settled",
};

/** The engine record owns both history and reply eligibility, including sibling closures. */
export function taskQuestions(task: TaskView) {
  return taskQuestionRows(task).map(({ statusKind, tagKind, ...row }) => ({
    ...row,
    status: STATUS[statusKind](task),
    tag: TAG[tagKind],
  }));
}

export function answerState(entry: TimelineEntry): string {
  switch (entry.state) {
    case "received":
    case "seen":
      return "Recorded; not yet applied";
    case "applied":
      return entry.revision === null
        ? "Applied to the task"
        : `Applied as revision ${entry.revision}`;
    case "closed":
      return "Superseded; not applied";
    default:
      return entry.state ?? "Recorded";
  }
}
