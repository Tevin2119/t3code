import { describe, expect, it } from "vite-plus/test";

import {
  boardTaskAnswerError,
  type BoardTaskRequestItem,
  boardTaskRequestLabel,
} from "./boardTaskRequest.ts";
import { isBoardTaskRequestActivityGroup } from "./work-log/threadFeed.ts";

type ActivityGroup = Parameters<typeof isBoardTaskRequestActivityGroup>[0];
const group = (...types: ReadonlyArray<string>) =>
  ({
    activities: types.map((type) => ({ projectedItem: { item: { type } } })),
  }) as unknown as ActivityGroup;

const request = (resolution: BoardTaskRequestItem["resolution"]) =>
  ({
    draft: { board: "delivery", title: "Fix the sidebar", body: "Details" },
    resolution,
  }) as BoardTaskRequestItem;
const filed = (board: string | null) =>
  request({
    status: "filed",
    filing: {
      created: true,
      task: {
        id: "task-1",
        number: 42,
        board,
        team: "development",
        state: "open",
        origin: "thread",
      },
    },
  });

describe("board task requests", () => {
  it.each([
    ["a lone board task request", group("board_task_request"), true],
    ["another request kind", group("feedback_request"), false],
    ["a request among other work", group("board_task_request", "tool_call"), false],
    ["an empty group", group(), false],
  ])("routes %s", (_name, entry, expected) => {
    expect(isBoardTaskRequestActivityGroup(entry)).toBe(expected);
  });

  it.each([
    [request({ status: "pending" }), "Waiting in the original thread"],
    [filed("operations"), "Filed #42 on operations"],
    [filed(null), "Filed #42 on delivery"],
    [request({ status: "declined" }), "Filing declined"],
    [request({ status: "cancelled" }), "Filing cancelled"],
    [request({ status: "failed", message: "Board is closed" }), "Filing failed"],
  ])("labels %#", (item, expected) => {
    expect(boardTaskRequestLabel(item)).toBe(expected);
  });

  it.each([
    [{ _tag: "OrchestratorMcpFailure", message: "Board is closed" }, "Board is closed"],
    [{ _tag: "OrchestratorMcpFailure" }, "Could not send your answer. Try again."],
    [{ _tag: "OtherFailure", message: "secret detail" }, "Could not send your answer. Try again."],
    [new Error("boom"), "Could not send your answer. Try again."],
    [null, "Could not send your answer. Try again."],
  ])("explains failure %#", (failure, expected) => {
    expect(boardTaskAnswerError(failure)).toBe(expected);
  });
});
