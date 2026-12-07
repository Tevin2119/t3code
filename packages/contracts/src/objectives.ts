import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

/**
 * Objectives: product goals above board tasks. They are kept in their own database, apart from
 * the board and the engine, and name board tasks by id only.
 */

const OBJECTIVE_TITLE_MAX = 200;
const OBJECTIVE_DESCRIPTION_MAX = 5_000;
const OBJECTIVE_PRODUCT_MAX = 100;
export const OBJECTIVE_TASK_IDS_MAX = 100;

export const ObjectiveId = Schema.String.check(Schema.isPattern(/^obj-[\w-]{1,64}$/));
export type ObjectiveId = typeof ObjectiveId.Type;

export const ObjectiveStatus = Schema.Literals(["not_started", "in_progress", "done"]);
export type ObjectiveStatus = typeof ObjectiveStatus.Type;

export const ObjectiveProgress = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/** A board task's id, as the engine's routes take it. */
export const ObjectiveTaskId = Schema.String.check(Schema.isPattern(/^[\w-]{1,100}$/));

const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(OBJECTIVE_TITLE_MAX));
const Description = TrimmedString.check(Schema.isMaxLength(OBJECTIVE_DESCRIPTION_MAX));
const Product = TrimmedNonEmptyString.check(Schema.isMaxLength(OBJECTIVE_PRODUCT_MAX));
const TaskIds = Schema.Array(ObjectiveTaskId).check(Schema.isMaxLength(OBJECTIVE_TASK_IDS_MAX));

export const Objective = Schema.Struct({
  id: ObjectiveId,
  product: Schema.String,
  title: Schema.String,
  description: Schema.String,
  status: ObjectiveStatus,
  progress: ObjectiveProgress,
  taskIds: Schema.Array(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Who made the last change: a person's client, or the agent thread that called the tool. */
  updatedBy: Schema.String,
});
export type Objective = typeof Objective.Type;

export const ObjectivesListInput = Schema.Struct({
  product: Schema.optional(Product),
});
export type ObjectivesListInput = typeof ObjectivesListInput.Type;

export const ObjectivesListResult = Schema.Struct({
  objectives: Schema.Array(Objective),
});
export type ObjectivesListResult = typeof ObjectivesListResult.Type;

export const ObjectiveCreateInput = Schema.Struct({
  product: Product,
  title: Title,
  description: Schema.optional(Description),
  status: Schema.optional(ObjectiveStatus),
  progress: Schema.optional(ObjectiveProgress),
  taskIds: Schema.optional(TaskIds),
});
export type ObjectiveCreateInput = typeof ObjectiveCreateInput.Type;

/** Fields left out stay as they are. */
export const ObjectiveUpdateInput = Schema.Struct({
  id: ObjectiveId,
  product: Schema.optional(Product),
  title: Schema.optional(Title),
  description: Schema.optional(Description),
  status: Schema.optional(ObjectiveStatus),
  progress: Schema.optional(ObjectiveProgress),
  taskIds: Schema.optional(TaskIds),
});
export type ObjectiveUpdateInput = typeof ObjectiveUpdateInput.Type;

export const ObjectiveRemoveInput = Schema.Struct({ id: ObjectiveId });
export type ObjectiveRemoveInput = typeof ObjectiveRemoveInput.Type;

export class ObjectivesError extends Schema.TaggedError<ObjectivesError>()("ObjectivesError", {
  reason: Schema.Literals(["not-found", "unavailable"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * `objectives`, the agents' tool: read goals, and move one's status or progress. Agents do not
 * create or remove goals; people do that on the Objectives page.
 */
export const ObjectivesAgentToolInput = Schema.Struct({
  action: Schema.Literals(["list", "get", "update"]),
  product: Schema.optional(Product),
  objective: Schema.optional(ObjectiveId),
  status: Schema.optional(ObjectiveStatus),
  progress: Schema.optional(ObjectiveProgress),
});
export type ObjectivesAgentToolInput = typeof ObjectivesAgentToolInput.Type;

export const ObjectivesAgentToolResult = Schema.Struct({
  objectives: Schema.Array(Objective),
});
export type ObjectivesAgentToolResult = typeof ObjectivesAgentToolResult.Type;
