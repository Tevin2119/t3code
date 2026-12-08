import {
  waitingWords,
  type TaskView,
  type TimelineEntry,
} from "@t3tools/client-runtime/delivery/delivery";
import { seatModel, wholeName } from "@t3tools/client-runtime/delivery/task-detail";
import type { ProjectId, ThreadPullRequestLink } from "@t3tools/contracts";
import { harnessDriver } from "./board.logic.ts";

/** The task's read: its parse, and the problem to show, even over a task read earlier. */
export function taskReadState(input: {
  readonly body: unknown;
  readonly error: string | null;
  readonly task: TaskView | null;
  readonly unreadable: string;
}): { readonly loading: boolean; readonly problem: string | null } {
  if (input.error !== null) return { loading: false, problem: input.error };
  if (input.body === null) return { loading: true, problem: null };
  // A body the engine sent that is not a task reads as a failure, not as still loading.
  return { loading: false, problem: input.task === null ? input.unreadable : null };
}

/** web's TeamRows on a phone: each seat on the task, its harness's driver and model, and its wait. */
export function taskSeatRows(task: Pick<TaskView, "card" | "council" | "settings">) {
  return task.card.workers.map((worker) => ({
    key: `${worker.seat}:${worker.stage}`,
    seat: worker.seat,
    driver: harnessDriver(worker.harness),
    harness: worker.harness,
    model: seatModel(task, worker.seat),
    stage: worker.stage,
    specialist: worker.specialist,
    waiting: worker.waiting === null ? null : waitingWords(worker.waiting),
    waitingWhy: worker.waitingWhy,
    since: worker.since,
  }));
}

/** The whole this task is a part of: the engine's `partOf`, else its parent, by id and name. */
export function taskWhole(
  task: Pick<TaskView, "card" | "parent">,
): { readonly id: string; readonly name: string | null } | null {
  const { partOf } = task.card;
  if (partOf !== null) return { id: partOf.id, name: wholeName(partOf) };
  const parent = task.parent;
  if (parent === null) return null;
  return {
    id: parent.id,
    name: wholeName({
      id: parent.id,
      number: parent.number || null,
      title: parent.title,
      here: true,
    }),
  };
}

/** A phone shows the latest entries of a long log, and the rest on request. */
export const RECENT_ENTRIES = 12;

export function recentEntries(
  entries: ReadonlyArray<TimelineEntry>,
  all: boolean,
): { readonly entries: ReadonlyArray<TimelineEntry>; readonly earlier: number } {
  if (all || entries.length <= RECENT_ENTRIES) return { entries, earlier: 0 };
  return {
    entries: entries.slice(entries.length - RECENT_ENTRIES),
    earlier: entries.length - RECENT_ENTRIES,
  };
}

const WEB_URL = /^https?:\/\//i;

/** Whether a link opens outside the app; the engine's stand-in hosts have no web address. */
export const isWebUrl = (url: string) => WEB_URL.test(url);

/**
 * How this device opens the task's pull request: Nitro's own view when the task's thread links
 * the same one (that gives its project and repository), else its web address, else not at all.
 */
export function taskPullRequestTarget(
  pullRequest: { readonly number: number; readonly url: string } | null,
  thread: {
    readonly projectId: ProjectId;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  } | null,
):
  | {
      readonly kind: "screen";
      readonly projectId: ProjectId;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }
  | { readonly kind: "web"; readonly url: string }
  | null {
  if (pullRequest === null) return null;
  const link = thread?.pullRequests?.find(
    (item) =>
      item.url === pullRequest.url ||
      (item.number === pullRequest.number && pullRequest.url.includes(item.repository)),
  );
  if (thread !== null && link !== undefined) {
    return {
      kind: "screen",
      projectId: thread.projectId,
      host: link.host,
      repository: link.repository,
      number: link.number,
    };
  }
  return isWebUrl(pullRequest.url) ? { kind: "web", url: pullRequest.url } : null;
}
