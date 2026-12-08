import { msg, type Msg } from "gt-i18n";

import { WORK_STAGE_TITLE, workStageOf } from "./boardLaneCards.ts";
import { BOARD_LANE, boardLaneOf, boardLaneTitle } from "./boardLanes.ts";
import {
  parseTarget,
  type CouncilSeat,
  type DeliveryCard,
  type DeliveryPublication,
  type DeliveryTarget,
  type TaskBrief,
  type TaskView,
  type TimelineEntry,
} from "./delivery.ts";
import { LANE_TITLE } from "./deliveryBoard.ts";

type Resolve = (message: string | Msg) => string;

/** A task's parts or follow-ups: those in play, those delivered, and earlier work kept for history. */
export function relatedTaskGroups(tasks: ReadonlyArray<TaskBrief>) {
  const historical = tasks.filter(
    (task) =>
      ["rejected", "moved", "superseded"].includes(task.state) ||
      (task.state === "closed" && task.lane !== "completed"),
  );
  const completed = tasks.filter((task) => task.state === "merged" || task.lane === "completed");
  const excluded = new Set([...historical, ...completed].map((task) => task.id));
  const current = tasks.filter((task) => !excluded.has(task.id));
  return { current, completed, historical };
}

/**
 * The whole a part belongs to, by what the engine knows of it. A part that came from another
 * engine without its parent may know neither its number nor its title: then it is named by none.
 */
export function wholeName(partOf: NonNullable<DeliveryCard["partOf"]>): string | null {
  const number = partOf.number === null ? null : `#${partOf.number}`;
  const title = partOf.title?.trim() || null;
  return number && title ? `${number} ${title}` : (number ?? title);
}

/** The stage the engine reports: the lane, the In work stage, and whether the task is held. */
export function taskStageWords(
  task: Pick<TaskView, "lane" | "state" | "held" | "card">,
  m: Resolve,
): string {
  const lane = boardLaneOf(task.lane ?? "");
  return [
    boardLaneTitle(lane, m, LANE_TITLE[lane] ?? task.state),
    lane === BOARD_LANE.inWork ? m(WORK_STAGE_TITLE[workStageOf(task.card)]) : null,
    task.held ? m(msg("paused")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** A board as `/api/boards` lists it; a malformed entry is left out. */
export interface ListedBoard {
  readonly id: string;
  readonly title: string;
  readonly target: DeliveryTarget | null;
  readonly linkedVisibility: "shared" | "private";
}

export function parseBoardList(body: unknown): ReadonlyArray<ListedBoard> {
  return (Array.isArray(body) ? body : []).flatMap((item: unknown) =>
    item && typeof item === "object" && "id" in item && "title" in item
      ? [
          {
            id: String(item.id),
            title: String(item.title),
            target: "target" in item ? parseTarget(item.target) : null,
            linkedVisibility:
              "linkedVisibility" in item && item.linkedVisibility === "shared"
                ? ("shared" as const)
                : ("private" as const),
          },
        ]
      : [],
  );
}

/** The engine log as shown: its steps of detail only when asked for, and how many are hidden. */
export function shownTimeline(timeline: ReadonlyArray<TimelineEntry>, everyStep: boolean) {
  const entries = everyStep ? timeline : timeline.filter((entry) => !entry.detail);
  return { entries, hidden: timeline.length - entries.length };
}

/** The task's latest publication, which carries the pull request a person would open. */
export const latestPublication = (
  task: Pick<TaskView, "publications">,
): DeliveryPublication | null => task.publications[task.publications.length - 1] ?? null;

/** The model a running seat reports: the one attested, then the one used, then the one asked for. */
export const councilSeatModel = (
  seat: Pick<CouncilSeat, "attestedModel" | "actualModel" | "requestedModel">,
): string | null => seat.attestedModel?.model ?? seat.actualModel ?? seat.requestedModel;

/** The model a seat runs on: what its run reports, else the seat's setting for this task. */
export function seatModel(
  task: Pick<TaskView, "council" | "settings">,
  seat: string,
): string | null {
  const running = task.council?.seats.find((item) => item.seat === seat);
  return (
    (running === undefined ? null : councilSeatModel(running)) ??
    task.settings.find((item) => item.seat === seat)?.effective.model ??
    null
  );
}

/**
 * What became of a publication, in web's words: open for review, merged, closed, or a failed
 * attempt with its reason. Never a merge for a pull request that is only open.
 */
export function publicationWords(
  publication: Pick<DeliveryPublication, "state" | "attempts" | "error">,
  m: Resolve,
): string {
  switch (publication.state) {
    case "failed":
      return m(
        msg`Publishing failed (attempt ${{ attempts: publication.attempts }}): ${{
          error: publication.error ?? m(msg("no reason given")),
        }}. Nothing was merged.`,
      );
    case "merged":
      return m(msg("Merged on the repository host."));
    case "closed":
      return m(msg("Closed on the repository host without a merge."));
    case "pr-open":
      return m(msg("Open for review. Merging is done on the repository host, not by the team."));
    default:
      return `${publication.state}.`;
  }
}
