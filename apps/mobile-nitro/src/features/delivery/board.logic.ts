import type { DeliveryCard, DeliveryLane } from "@t3tools/client-runtime/delivery/delivery";
import { DELIVERY_HARNESS_BY_DRIVER } from "@t3tools/contracts";

/** The board every engine has; web falls back to it too when a chosen board is gone. */
export const DEFAULT_BOARD_SET = "unsorted";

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
  const remembered = saved[environmentId];
  if (remembered === undefined) return DEFAULT_BOARD_SET;
  if (listed === null || listed.some((set) => set.id === remembered)) return remembered;
  return DEFAULT_BOARD_SET;
}

/** The saved choices with this environment's board replaced; the default is not stored. */
export function withBoardChoice(
  saved: Readonly<Record<string, string>>,
  environmentId: string,
  set: string,
): Readonly<Record<string, string>> {
  const { [environmentId]: _previous, ...rest } = saved;
  return set === DEFAULT_BOARD_SET ? rest : { ...rest, [environmentId]: set };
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

const DRIVER_BY_HARNESS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(DELIVERY_HARNESS_BY_DRIVER).map(([driver, harness]) => [harness, driver]),
);

/** The T3 provider driver of the first seat on a card, for its icon; null with no seat on it. */
export function cardSeatDriver(card: Pick<DeliveryCard, "workers">): {
  readonly seat: string;
  readonly driver: string | null;
} | null {
  const worker = card.workers.find((item) => !item.waiting) ?? card.workers[0];
  if (worker === undefined) return null;
  return {
    seat: worker.seat,
    driver: worker.harness === null ? null : (DRIVER_BY_HARNESS[worker.harness] ?? null),
  };
}
