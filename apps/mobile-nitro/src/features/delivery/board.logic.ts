import { boardLaneTitle } from "@t3tools/client-runtime/delivery/board-lanes";
import {
  nowLine,
  seatsAtWork,
  type DeliveryCard,
  type DeliveryLane,
} from "@t3tools/client-runtime/delivery/delivery";
import { boardSetOf } from "@t3tools/client-runtime/delivery/delivery-board";
import { DELIVERY_HARNESS_BY_DRIVER } from "@t3tools/contracts/delivery";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";

/** Web's gate for its Board entry: the environment's server has delivery turned on. */
export const deliveryBoardEnabled = (
  settings: { readonly delivery?: { readonly enabled?: boolean } | undefined } | null,
): boolean => settings?.delivery?.enabled === true;

/** Web's board read, on its default view: every column of the chosen board. */
export const boardLanesPath = (set: string) =>
  `/api/lanes?view=development&set=${encodeURIComponent(set)}`;

/**
 * The board shown for an environment: the one remembered for it while the engine still lists it
 * (or before the first read lists anything), else the board every engine has.
 */
export function chosenBoardSet(
  saved: Readonly<Record<string, string>>,
  environmentId: string,
  listed: ReadonlyArray<{ readonly id: string }> | null,
): string {
  const remembered = boardSetOf(saved[environmentId] ?? "");
  if (listed === null || listed.some((set) => set.id === remembered)) return remembered;
  return boardSetOf("");
}

/** A remembered board a successful listing no longer has, so the saved choice is cleared. */
export const rememberedBoardGone = (
  saved: Readonly<Record<string, string>>,
  environmentId: string,
  listed: ReadonlyArray<{ readonly id: string }> | null,
): boolean => {
  const remembered = saved[environmentId];
  return (
    remembered !== undefined && listed !== null && !listed.some((set) => set.id === remembered)
  );
};

/** The saved choices with this environment's board replaced; the default is not stored. */
export function withBoardChoice(
  saved: Readonly<Record<string, string>>,
  environmentId: string,
  set: string,
): Readonly<Record<string, string>> {
  const { [environmentId]: _previous, ...rest } = saved;
  return boardSetOf(set) === boardSetOf("") ? rest : { ...rest, [environmentId]: set };
}

/** Web's reset: the engine refused the read because the chosen board is gone. */
export const boardRefusedAsGone = (error: string | null, set: string): boolean =>
  error !== null && /no board "/.test(error) && set !== boardSetOf("");

/**
 * The title menu's boards: those the engine listed, with the shown one and the default added
 * when the engine has not listed them, so a remembered board can always be switched away from.
 * Null when there is no other board to switch to.
 */
export function boardMenuItems(
  listed: ReadonlyArray<{ readonly id: string; readonly title: string }> | null,
  set: string,
): ReadonlyArray<{ readonly id: string; readonly title: string }> | null {
  const items = [...(listed ?? [])];
  for (const id of [boardSetOf(""), set]) {
    if (!items.some((item) => item.id === id)) items.push({ id, title: id });
  }
  return items.length > 1 ? items : null;
}

/**
 * The lane a phone shows: the one picked while the board still has it, else the first lane
 * holding cards, so a board opens on work rather than on empty Drafts.
 */
export function shownLane(
  lanes: ReadonlyArray<DeliveryLane>,
  picked: string | null,
): DeliveryLane | null {
  return (
    lanes.find((lane) => lane.lane === picked) ??
    lanes.find((lane) => lane.cards.length > 0) ??
    lanes[0] ??
    null
  );
}

/** A lane's name; an engine lane sent with neither id nor title still gets one. */
export function laneLabel(lane: DeliveryLane, m: MessageResolver): string {
  const title = boardLaneTitle(lane.lane, m, lane.title).trim();
  return title === "" ? m(msg({ context: "a board lane the engine sent unnamed" })`Other`) : title;
}

/** web's WaitingOn line (taskParts.tsx): what a card's work is doing, else what it waits on. */
export function cardStateLabel(
  card: Pick<DeliveryCard, "workers" | "stage" | "waitingOn" | "state">,
  m: MessageResolver,
): string {
  if (card.workers.length > 0) return nowLine(card) ?? card.state;
  if (card.stage && card.waitingOn === "team") {
    return m(msg({ context: "a board task's stage, e.g. At build" })`At ${{ stage: card.stage }}`);
  }
  switch (card.waitingOn) {
    case "person":
      return m(msg("Waiting on you"));
    case "team":
      return m(msg("With the team"));
    case "clock":
      return m(msg("Waiting to try again"));
    case "task":
      return m(msg("Waiting for another task"));
    case null:
      return card.state;
    default:
      return card.waitingOn;
  }
}

/** How long ago a card changed; null when the engine sent no time this client can read. */
export function cardAge(updated: string, now: number, m: MessageResolver): string | null {
  return updated === "" || Number.isNaN(Date.parse(updated))
    ? null
    : formatCompactRelativeTime(updated, m, now);
}

const DRIVER_BY_HARNESS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(DELIVERY_HARNESS_BY_DRIVER).map(([driver, harness]) => [harness, driver]),
);

/** The T3 provider driver an engine harness runs, for its icon; null for one T3 does not know. */
export const harnessDriver = (harness: string | null): string | null =>
  harness === null ? null : (DRIVER_BY_HARNESS[harness] ?? null);

/** The seat shown on a card, working before held, and its T3 provider driver for the icon. */
export function cardSeatDriver(card: Pick<DeliveryCard, "workers">): {
  readonly seat: string;
  readonly driver: string | null;
} | null {
  const worker = seatsAtWork(card)[0] ?? card.workers[0];
  if (worker === undefined) return null;
  return { seat: worker.seat, driver: harnessDriver(worker.harness) };
}
