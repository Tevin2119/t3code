import type { Objective, ObjectiveStatus } from "@t3tools/contracts";

const STATUS_ORDER: ReadonlyArray<ObjectiveStatus> = ["in_progress", "not_started", "done"];

export const STATUS_LABELS: Record<ObjectiveStatus, string> = {
  in_progress: "In progress",
  not_started: "Not started",
  done: "Done",
};

export const STATUS_CHOICES = STATUS_ORDER.map((value) => ({ value, label: STATUS_LABELS[value] }));

const DEFAULT_PRODUCT = "PolyMania";

export interface ObjectiveGroup {
  readonly status: ObjectiveStatus;
  readonly objectives: ReadonlyArray<Objective>;
}

/** In progress first, then not started, then done; newest change first within each. */
export function groupObjectives(
  objectives: ReadonlyArray<Objective>,
): ReadonlyArray<ObjectiveGroup> {
  return STATUS_ORDER.map((status) => ({
    status,
    objectives: objectives
      .filter((objective) => objective.status === status)
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  }));
}

export function countByStatus(
  objectives: ReadonlyArray<Objective>,
): Record<ObjectiveStatus, number> {
  const counts: Record<ObjectiveStatus, number> = { in_progress: 0, not_started: 0, done: 0 };
  for (const objective of objectives) counts[objective.status] += 1;
  return counts;
}

/** Products with objectives, plus the default one, so a first objective has somewhere to go. */
export function productsOf(objectives: ReadonlyArray<Objective>): ReadonlyArray<string> {
  return [
    ...new Set([DEFAULT_PRODUCT, ...objectives.map((objective) => objective.product)]),
  ].toSorted((a, b) => a.localeCompare(b));
}

/** What status a progress change implies, as the server settles it: 100 is not done until said. */
export function progressFor(status: ObjectiveStatus, progress: number): number {
  return status === "done" ? 100 : status === "not_started" ? 0 : progress;
}
