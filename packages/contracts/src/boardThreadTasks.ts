import * as Schema from "effect/Schema";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";

/** The engine's brief in a board task's thread is the message whose id starts with this. */
const BOARD_BRIEF_MESSAGE_PREFIX = "message:board-brief:";
export const isBoardBriefMessageId = (id: string | null | undefined) =>
  typeof id === "string" && id.startsWith(BOARD_BRIEF_MESSAGE_PREFIX);

export const BoardTaskBoardId = Schema.String.check(Schema.isPattern(/^[\w-]{1,100}$/));

export function isReservedBoardTaskBoard(board: string): boolean {
  return ["unsorted", "all", "pilot", "qualification"].includes(board);
}

const NonBlank = Schema.String.check(Schema.isNonEmpty(), Schema.isPattern(/\S/));

export const BoardTaskDraft = Schema.Struct({
  board: BoardTaskBoardId,
  title: NonBlank.check(Schema.isMaxLength(120)),
  body: NonBlank.check(Schema.isMaxLength(20_000)),
  context: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8_000))),
});
export type BoardTaskDraft = typeof BoardTaskDraft.Type;

/** A person files a draft from a thread of this environment; the server stamps its origin. */
export const BoardThreadFilingInput = Schema.Struct({
  threadId: ThreadId,
  board: BoardTaskDraft.fields.board,
  title: BoardTaskDraft.fields.title,
  body: BoardTaskDraft.fields.body,
});
export type BoardThreadFilingInput = typeof BoardThreadFilingInput.Type;

const FiledTask = Schema.Struct({
  id: Schema.String,
  number: Schema.Number,
  board: Schema.NullOr(Schema.String),
  team: Schema.String,
  state: Schema.String,
  origin: Schema.String,
});

export const BoardTaskFiling = Schema.Struct({
  created: Schema.Boolean,
  task: FiledTask,
  route: Schema.optionalKey(Schema.String),
});

export const BoardTaskOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("filed"), filing: BoardTaskFiling }),
  Schema.Struct({ status: Schema.Literals(["declined", "cancelled"]) }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String }),
]);
export type BoardTaskOutcome = typeof BoardTaskOutcome.Type;

export const BoardTaskResolution = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending") }),
  BoardTaskOutcome,
]);
export type BoardTaskResolution = typeof BoardTaskResolution.Type;

export const BoardTaskAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Literals(["file", "decline"]),
});
export type BoardTaskAnswerInput = typeof BoardTaskAnswerInput.Type;
